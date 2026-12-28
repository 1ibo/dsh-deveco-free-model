/**
 * Project DSH's provider-neutral message vocabulary onto DeepSeek/DevEco's
 * OpenAI Chat Completions wire shape. Both the current first-class `tool`
 * message and the older `tool-result` wrapper inside a user message are
 * accepted, because installed session histories can contain either.
 */

export function blocksOf(content) {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return []
  return content.flatMap(part => {
    if (typeof part === 'string') return [{ type: 'text', text: part }]
    if (!part || typeof part !== 'object') return []
    if (part.type === 'input_text' || part.type === 'output_text') {
      return [{ ...part, type: 'text', text: String(part.text ?? '') }]
    }
    return [part]
  })
}

export function textOf(blocks) {
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function toolResultCallId(block, message) {
  const id = block?.toolCallId ?? block?.callId ?? message?.source?.callId
  return typeof id === 'string' && id !== '' ? id : undefined
}

function toolContent(blocks) {
  const parts = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'image') parts.push('[image content omitted by DSH adapter]')
  }
  const text = parts.join('\n')
  return text !== '' ? text : '(no output)'
}

function pushToolResult(out, callId, content, isError) {
  if (!callId) return
  const text = toolContent(content)
  out.push({ role: 'tool', tool_call_id: callId, content: isError && !text.startsWith('Error') ? `Error: ${text}` : text })
}

/**
 * Drop unanswered assistant tool calls and orphaned tool results. A turn
 * interrupted between call and result would otherwise make every later turn
 * fail with an upstream 400.
 */
function repairToolPairing(rows) {
  const answered = new Set()
  for (const row of rows) if (row.role === 'tool') answered.add(row.tool_call_id)
  const kept = new Set()
  const out = []
  for (const row of rows) {
    if (row.role === 'tool') {
      if (kept.has(row.tool_call_id)) out.push(row)
      continue
    }
    if (row.role !== 'assistant' || !Array.isArray(row.tool_calls) || row.tool_calls.length === 0) {
      out.push(row)
      continue
    }
    const calls = row.tool_calls.filter(call => answered.has(call.id) && typeof call.function?.name === 'string' && call.function.name !== '')
    for (const call of calls) kept.add(call.id)
    if (calls.length === 0) {
      if (typeof row.content === 'string' && row.content !== '') out.push({ role: 'assistant', content: row.content })
      continue
    }
    out.push({
      ...row,
      content: typeof row.content === 'string' && row.content !== '' ? row.content : null,
      tool_calls: calls,
    })
  }
  return out
}

/** Convert GenerateOptions.messages into OpenAI Chat Completions messages. */
export function toOpenAiMessages(messages) {
  const rows = []
  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue
    const role = message.role
    if (role === 'tool') {
      const callId = toolResultCallId(undefined, message)
      pushToolResult(rows, callId, blocksOf(message.content), message.isError === true)
      continue
    }

    let blocks = blocksOf(message.content)
    const wrappedResults = blocks.filter(block => block?.type === 'tool-result')
    if (wrappedResults.length > 0) {
      for (const result of wrappedResults) {
        pushToolResult(rows, toolResultCallId(result, message), blocksOf(result.content), result.isError === true)
      }
      blocks = blocks.filter(block => block?.type !== 'tool-result')
      if (blocks.length === 0) continue
    }

    if (role === 'system' || role === 'developer') {
      const text = textOf(blocks)
      if (text !== '') rows.push({ role: 'system', content: text })
      continue
    }

    if (role === 'assistant') {
      const text = textOf(blocks)
      const calls = []
      for (const block of blocks) {
        if (block?.type !== 'tool-call') continue
        const id = String(block.id ?? '')
        const name = String(block.name ?? '')
        if (id === '' || name === '') continue
        const args = typeof block.arguments === 'string'
          ? block.arguments
          : JSON.stringify(block.arguments ?? {})
        calls.push({ id, type: 'function', function: { name, arguments: args } })
      }
      if (text === '' && calls.length === 0) continue
      const entry = { role: 'assistant', content: text !== '' ? text : null }
      if (calls.length > 0) entry.tool_calls = calls
      rows.push(entry)
      continue
    }

    if (role === 'user') {
      const parts = []
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          if (block.text !== '') parts.push(block.text)
        } else if (block?.type === 'image') {
          parts.push('[image content omitted by DSH adapter]')
        }
      }
      const text = parts.join('\n')
      if (text !== '') rows.push({ role: 'user', content: text })
    }
  }
  return repairToolPairing(rows)
}

/** Convert DSH flat ToolSchema entries to OpenAI Chat Completions tool definitions. */
export function toOpenAiTools(tools) {
  const out = []
  for (const tool of tools ?? []) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name.trim() === '') continue
    const parameters = tool.parameters !== null && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
      ? tool.parameters
      : { type: 'object', properties: {} }
    out.push({
      type: 'function',
      function: {
        name: tool.name.trim(),
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters,
      },
    })
  }
  return out
}
