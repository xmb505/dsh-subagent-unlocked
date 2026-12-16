/** Pure helpers for dsh-subagent-unlocked. No DSH imports on purpose. */

/** Properties added to the official delegation tool schemas. */
export const MODEL_SELECTION_PROPERTIES = Object.freeze({
  provider: {
    type: 'string',
    description: 'LLM provider id for the child. Supply together with `model`; omit all model fields to inherit the parent route.',
  },
  model: {
    type: 'string',
    description: 'Model id within `provider`. Supply together with `provider`.',
  },
  reasoning_effort: {
    type: 'string',
    description: 'Reasoning effort id for the selected model. Requires `provider` and `model`; omit to use the model default.',
  },
})

/**
 * Validate the plugin's optional manual caps.
 * @param config - raw plugin config.
 * @returns `{ maxDepth, maxActiveSubagents }`, each undefined when unlimited.
 */
export function readLimits(config) {
  const maxDepth = config?.maxDepth
  const maxActiveSubagents = config?.maxActiveSubagents
  if (maxDepth !== undefined && (!Number.isSafeInteger(maxDepth) || maxDepth < 0)) {
    throw new TypeError('dsh-subagent-unlocked: maxDepth must be a non-negative safe integer')
  }
  if (maxActiveSubagents !== undefined && (!Number.isSafeInteger(maxActiveSubagents) || maxActiveSubagents < 1)) {
    throw new TypeError('dsh-subagent-unlocked: maxActiveSubagents must be a positive safe integer')
  }
  return { maxDepth, maxActiveSubagents }
}

/**
 * Clone an official parameter schema and add the optional model fields.
 * @param parameters - official JSON schema object.
 * @returns a detached schema with provider/model/reasoning_effort.
 */
export function withModelParameters(parameters) {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)
    || parameters.type !== 'object' || parameters.properties === null
    || typeof parameters.properties !== 'object' || Array.isArray(parameters.properties)) {
    throw new Error('dsh-subagent-unlocked: official subagent tool parameters have an unexpected shape')
  }
  const copy = structuredClone(parameters)
  copy.properties = { ...copy.properties, ...MODEL_SELECTION_PROPERTIES }
  return copy
}

/**
 * Parse optional model fields from a delegation or switch tool call.
 * @param args - model-facing arguments.
 * @returns `{ provider, model, reasoningEffort? }`, or undefined when all three fields are absent.
 */
export function parseModelSelection(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  const { provider, model, reasoning_effort: effort } = args
  if (provider === undefined && model === undefined && effort === undefined) return undefined
  if (typeof provider !== 'string' || provider.length === 0
    || typeof model !== 'string' || model.length === 0) {
    throw new Error(effort !== undefined
      ? 'provider and model must both be non-empty strings; reasoning_effort requires both'
      : 'provider and model must both be non-empty strings supplied together')
  }
  if (effort !== undefined && (typeof effort !== 'string' || effort.length === 0)) {
    throw new Error('reasoning_effort must be a non-empty string when supplied')
  }
  // Keep the key even when absent: spreading `reasoningEffort: undefined`
  // over the parent's options is what clears an inherited effort on the same
  // provider/model route (matching official requestedAgentOptions).
  return { provider, model, reasoningEffort: effort }
}

/**
 * Whether a session header names a direct child of callerId.
 * @param header - target session header.
 * @param callerId - calling agent id.
 * @returns true only for a live subagent whose direct parent is the caller.
 */
export function isDirectChildHeader(header, callerId) {
  return header?.origin === 'subagent' && header?.parentSession === callerId
}

/** Render one provider row. */
export function formatProvider(provider) {
  return `${provider.id} — ${provider.name}`
}

/** Render one model row. */
export function formatModel(providerId, model) {
  return `${providerId}/${model.id} — ${model.name}${model.description === undefined ? '' : `: ${model.description}`}`
}

/** Render a model's reasoning efforts. */
export function formatEfforts(model) {
  const efforts = model.reasoning?.efforts ?? []
  return efforts.length === 0
    ? '(no advertised reasoning efforts)'
    : efforts.map(effort => (
      `${effort.id}${model.reasoning?.defaultEffort === effort.id ? ' (default)' : ''} — ${effort.name}`
      + (effort.description === undefined ? '' : `: ${effort.description}`)
    )).join('\n')
}
