/**
 * dsh-subagent-unlocked: runtime upgrade for the official DeepSeek Harness
 * subagent stack. The bundle patch disables the subagent settings UI and the
 * static model allowlist; this Host plugin removes the remaining runtime caps,
 * rewrites the official delegation tool definitions in place, and adds the
 * direct-parent-only `switch_model` tool. No profile or node_modules files are
 * modified.
 */

import {
  formatEfforts,
  formatModel,
  formatProvider,
  isDirectChildHeader,
  parseModelSelection,
  readLimits,
  withModelParameters,
} from './lib/core.js'

export const name = 'subagent-unlocked'
export const inject = ['tools', 'subagents', 'systemPrompt', 'llm', 'agents']

const PATCHED = Symbol.for('dsh-subagent-unlocked.patched')
const DELEGATION_TOOLS = ['subagent', 'subagent_fork']

/** Read the live LLM catalog; no session policy is consulted. */
async function listLiveModels(ctx, args, exec) {
  const llm = ctx.llm
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('list_subagent_models arguments must be an object')
  }
  const { provider, model } = args
  if (model !== undefined && provider === undefined) {
    throw new Error('`model` requires `provider`')
  }
  if (provider === undefined) {
    const providers = llm.listProviders()
    return providers.length === 0 ? '(no LLM providers)' : providers.map(formatProvider).join('\n')
  }
  if (typeof provider !== 'string' || provider.length === 0) {
    throw new Error('`provider` must be non-empty')
  }
  const providers = llm.listProviders()
  const registered = providers.find(candidate => candidate.id === provider)
  if (registered === undefined) {
    throw new Error(`LLM provider "${provider}" is not registered; available providers: `
      + (providers.map(candidate => candidate.id).join(', ') || '(none)'))
  }
  if (model === undefined) {
    const models = await llm.listModels(registered.id)
    exec.signal.throwIfAborted()
    return models.length === 0
      ? `(no advertised models for ${registered.id})`
      : models.map(entry => formatModel(registered.id, entry)).join('\n')
  }
  if (typeof model !== 'string' || model.length === 0) {
    throw new Error('`model` must be non-empty')
  }
  const info = await llm.resolveModelInfo(registered.id, model, exec.signal)
  exec.signal.throwIfAborted()
  return `${formatModel(registered.id, info)}\nReasoning efforts:\n${formatEfforts(info)}`
}

/** Validate a route through the live LLM runtime; absence of effort uses the model default. */
function preflightRoute(ctx, selection, signal) {
  const config = { provider: selection.provider, model: selection.model }
  if (selection.reasoningEffort !== undefined) config.reasoningEffort = selection.reasoningEffort
  return ctx.llm.resolveCallConfig(config, signal)
}

/** The optional Session persistence service used to switch inactive children. */
function sessionPersistenceOf(ctx) {
  return ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence
}

/** Build the clean payload stored in a durable model/selection event. */
function modelSelectionData(selection) {
  const data = { provider: selection.provider, model: selection.model }
  if (selection.reasoningEffort !== undefined) data.reasoningEffort = selection.reasoningEffort
  return data
}

/** Resolve once a running agent becomes idle, rejecting when the caller is cancelled. */
function waitForIdle(agent, signal) {
  signal.throwIfAborted()
  if (agent.status !== 'running') return Promise.resolve()
  if (typeof agent.whenIdle !== 'function') {
    throw new Error('switch_model cannot wait for the target: the live agent exposes no whenIdle()')
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const settle = (callback, value) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback(value)
    }
    const onAbort = () => settle(
      reject,
      signal.reason ?? new Error('switch_model was cancelled while waiting for the target to finish'),
    )
    signal.addEventListener('abort', onAbort, { once: true })
    agent.whenIdle().then(
      () => settle(resolve),
      error => settle(reject, error),
    )
  })
}

/** Wait until a running agent has no active turn; idle agents resolve immediately. */
async function waitUntilIdle(agent, signal) {
  while (agent.status === 'running') {
    await waitForIdle(agent, signal)
    signal.throwIfAborted()
  }
}

/** Append a durable model/selection event to an inactive child's stored session. */
async function persistModelSelection(ctx, targetId, selection, signal) {
  const persistence = sessionPersistenceOf(ctx)
  if (persistence === undefined) {
    throw new Error('switch_model cannot switch an inactive child: this deployment mounts no session persistence service')
  }
  const handle = await persistence.open(targetId, 'write', { signal })
  try {
    const { events } = await handle.read(0, undefined, { signal })
    signal.throwIfAborted()
    const nextSeq = events.length === 0 ? 0 : events[events.length - 1].seq + 1
    await handle.append([{
      type: 'model/selection',
      seq: nextSeq,
      time: Date.now(),
      data: modelSelectionData(selection),
    }], { signal })
    await handle.flush({ signal })
  } finally {
    await handle.close()
  }
}

/** Whether a write open lost a race to an active writer (for example a concurrent resume). */
function isAlreadyOwned(error) {
  return error !== null && typeof error === 'object' && error.name === 'SessionAlreadyOwnedError'
}

/** Wait briefly for a concurrent resume to publish its live agent. */
function abortableDelay(ms, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('switch_model was cancelled'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Build the new model-facing switch tool. */
function buildSwitchModelTool(ctx) {
  return {
    name: 'switch_model',
    description:
      'Change the LLM route of a direct child agent. Only the child\'s direct parent may call this; '
      + 'you cannot switch yourself, a sibling, an ancestor, or the root agent (the human changes the root '
      + 'model through the interface). Pass `target` as the child\'s agent name or session id, plus '
      + '`provider` and `model` (and optionally `reasoning_effort`). An idle live child switches immediately; '
      + 'a running child finishes its current turn first, then switches; an inactive child is switched in '
      + 'storage without waking it, and the selection applies the next time it runs. The change takes effect '
      + 'at the target\'s next model step.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Agent name or session id of a direct child of the caller (live or inactive).',
        },
        provider: {
          type: 'string',
          description: 'Registered LLM provider id.',
        },
        model: {
          type: 'string',
          description: 'Model id within `provider`.',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Reasoning effort id; omit to use the selected model\'s default.',
        },
      },
      required: ['target', 'provider', 'model'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const caller = exec.agent
      if (caller === undefined) throw new Error('switch_model requires a calling agent')
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('switch_model arguments must be an object')
      }
      if (typeof args.target !== 'string' || args.target.length === 0) {
        throw new Error('`target` must be a non-empty agent name or session id')
      }
      const selection = parseModelSelection(args)
      if (selection === undefined) throw new Error('switch_model requires both `provider` and `model`')
      const targetId = await ctx.subagents.resolveName(caller, args.target, exec.signal)
      if (targetId === caller.id) {
        throw new Error('switch_model cannot change the caller\'s own model; only a direct parent can switch a direct child')
      }
      const liveTarget = ctx.agents.get(targetId)
      if (liveTarget !== undefined) {
        if (!isDirectChildHeader(liveTarget.session?.header, caller.id)) {
          throw new Error('switch_model can only change a direct child of the caller; the target\'s direct parent must be the caller')
        }
        if (ctx.subagents.rootOf(caller).id !== ctx.subagents.rootOf(liveTarget).id) {
          throw new Error('switch_model can only change a direct child in the caller\'s own subagent tree')
        }
      } else {
        const persistence = sessionPersistenceOf(ctx)
        if (persistence === undefined) {
          throw new Error('switch_model cannot switch an inactive child: this deployment mounts no session persistence service')
        }
        const snapshot = await persistence.stat(targetId, { signal: exec.signal })
        exec.signal.throwIfAborted()
        if (snapshot === undefined) {
          throw new Error(`switch_model target "${args.target}" was not found among the caller's direct children`)
        }
        if (!isDirectChildHeader(snapshot.header, caller.id)) {
          throw new Error('switch_model can only change a direct child of the caller; the target\'s direct parent must be the caller')
        }
      }
      await preflightRoute(ctx, selection, exec.signal)
      exec.signal.throwIfAborted()

      for (let attempt = 0; attempt < 3; attempt++) {
        const target = ctx.agents.get(targetId)
        if (target !== undefined) {
          if (!isDirectChildHeader(target.session?.header, caller.id)) {
            throw new Error('switch_model can only change a direct child of the caller; the target\'s direct parent must be the caller')
          }
          if (ctx.subagents.rootOf(caller).id !== ctx.subagents.rootOf(target).id) {
            throw new Error('switch_model can only change a direct child in the caller\'s own subagent tree')
          }
          const waited = target.status === 'running'
          await waitUntilIdle(target, exec.signal)
          exec.signal.throwIfAborted()
          if (ctx.agents.get(targetId) === target) {
            target.model.select(selection)
            return `Changed ${target.id} to ${selection.provider}/${selection.model}`
              + `${selection.reasoningEffort === undefined ? '' : ` (effort ${selection.reasoningEffort})`}. `
              + (waited
                ? 'The running turn finished first; the change takes effect at the child\'s next model step.'
                : 'The change takes effect at the child\'s next model step.')
          }
          continue
        }
        try {
          await persistModelSelection(ctx, targetId, selection, exec.signal)
          exec.signal.throwIfAborted()
          return `Changed ${targetId} to ${selection.provider}/${selection.model}`
            + `${selection.reasoningEffort === undefined ? '' : ` (effort ${selection.reasoningEffort})`}. `
            + 'The child is inactive; the selection is stored and takes effect the next time it runs.'
        } catch (error) {
          if (!isAlreadyOwned(error)) throw error
          await abortableDelay(25, exec.signal)
        }
      }
      throw new Error(`switch_model could not record the change for "${args.target}" because the target stayed busy; retry after its current turn finishes`)
    },
  }
}

/**
 * Apply the runtime patch.
 * @param ctx - Host plugin context.
 * @param config - optional manual caps (`maxDepth`, `maxActiveSubagents`); absent means unlimited.
 */
export function apply(ctx, config = {}) {
  const limits = readLimits(config)
  const originalResolveMaxDepth = ctx.subagents.resolveMaxDepth
  if (typeof originalResolveMaxDepth !== 'function') {
    throw new Error('dsh-subagent-unlocked: official subagent runtime has no resolveMaxDepth method')
  }
  // Preserve the official 'provider-managed' sentinel: external backends
  // without depthLimit capability must keep receiving undefined.
  ctx.subagents.resolveMaxDepth = configured => (
    configured === 'provider-managed' ? undefined : limits.maxDepth
  )

  /** @type {Map<object, {maxActiveSubagents: () => number}>} */
  const patchedManagers = new Map()
  /** @type {Map<object, {description: string, parameters: object, execute: Function, isConcurrencySafe?: Function}>} */
  const patchedDefinitions = new Map()
  const capacity = () => limits.maxActiveSubagents ?? Number.MAX_SAFE_INTEGER

  const patchManager = () => {
    const manager = ctx.subagents.manager
    if (manager === undefined) return
    if (patchedManagers.has(manager)) return
    if (typeof manager.maxActiveSubagents !== 'function') {
      throw new Error('dsh-subagent-unlocked: official subagent manager has no maxActiveSubagents capacity reader')
    }
    patchedManagers.set(manager, { maxActiveSubagents: manager.maxActiveSubagents })
    manager.maxActiveSubagents = capacity
  }

  const patchDelegationDefinition = (definition, toolName) => {
    if (typeof definition.description !== 'string' || typeof definition.execute !== 'function'
      || definition.parameters?.type !== 'object' || typeof definition.parameters?.properties !== 'object'
      || typeof definition.parameters.properties.prompt !== 'object'
      || typeof definition.parameters.properties.description !== 'object') {
      throw new Error(`dsh-subagent-unlocked: official ${toolName} tool definition has an unexpected shape; refusing to patch`)
    }
    const original = {
      description: definition.description,
      parameters: definition.parameters,
      execute: definition.execute,
      isConcurrencySafe: definition.isConcurrencySafe,
    }
    const allowedPresets = Array.isArray(definition.parameters.properties.agent_preset?.enum)
      ? [...definition.parameters.properties.agent_preset.enum]
      : undefined
    definition.parameters = withModelParameters(definition.parameters)
    definition.description = `${definition.description} Optional \`provider\`, \`model\`, and \`reasoning_effort\` choose any currently registered child LLM route; omit them to inherit the parent route. Use \`list_subagent_models\` to inspect the live catalog, or \`switch_model\` to change a direct child later (including an inactive child).`
    definition.isConcurrencySafe = () => true
    definition.execute = async (args, exec) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(`${toolName} arguments must be an object`)
      }
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${toolName} requires a calling agent (exec.agent was undefined)`)
      if (typeof args.description !== 'string') throw new Error('`description` must be a string')
      if (typeof args.prompt !== 'string') throw new Error('`prompt` must be a string')
      for (const field of ['cwd', 'name']) {
        if (args[field] !== undefined && typeof args[field] !== 'string') {
          throw new Error(`\`${field}\` must be a string when supplied`)
        }
      }
      let agentPreset
      if (args.agent_preset !== undefined) {
        if (allowedPresets === undefined) {
          throw new Error('agent_preset selection is disabled for this tool instance')
        }
        if (typeof args.agent_preset !== 'string' || !allowedPresets.includes(args.agent_preset)) {
          throw new Error(allowedPresets.length === 0
            ? 'agent_preset selection is disabled for this tool instance'
            : `agent_preset must be one of: ${allowedPresets.join(', ')}`)
        }
        agentPreset = args.agent_preset
      }
      const selection = parseModelSelection(args)
      if (selection !== undefined) {
        await preflightRoute(ctx, selection, exec.signal)
      }
      exec.signal.throwIfAborted()
      const request = {
        provider: toolName === 'subagent_fork' ? 'fork' : 'spawn',
        label: args.description,
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        delivery: 'parent',
        signal: exec.signal,
      }
      if (args.cwd !== undefined) request.cwd = args.cwd
      if (args.name !== undefined) request.name = args.name
      if (agentPreset !== undefined) request.agentPreset = agentPreset
      if (selection !== undefined) request.agentOptions = selection
      if (limits.maxDepth !== undefined) request.maxDepth = limits.maxDepth
      const started = await ctx.subagents.startActivation(request)
      return { kind: 'activation', name: started.name }
    }
    Object.defineProperty(definition, PATCHED, { value: true, configurable: true })
    patchedDefinitions.set(definition, original)
  }

  const patchListDefinition = (definition) => {
    if (typeof definition.description !== 'string' || typeof definition.execute !== 'function'
      || definition.parameters?.type !== 'object' || typeof definition.parameters?.properties !== 'object') {
      throw new Error('dsh-subagent-unlocked: official list_subagent_models tool definition has an unexpected shape; refusing to patch')
    }
    const original = {
      description: definition.description,
      parameters: definition.parameters,
      execute: definition.execute,
      isConcurrencySafe: definition.isConcurrencySafe,
    }
    definition.description = 'Inspect the live LLM catalog for subagent model selection. No arguments lists every registered provider; `provider` lists that provider\'s advertised models; `provider` and `model` list that model and its reasoning efforts. The catalog is queried on every call; no static allowlist or session snapshot is used.'
    definition.isConcurrencySafe = () => true
    definition.execute = (args, exec) => listLiveModels(ctx, args, exec)
    Object.defineProperty(definition, PATCHED, { value: true, configurable: true })
    patchedDefinitions.set(definition, original)
  }

  const patchAgentTools = (agent) => {
    for (const toolName of DELEGATION_TOOLS) {
      const definition = ctx.tools.get(toolName, agent)
      if (definition === undefined || definition[PATCHED] === true) continue
      patchDelegationDefinition(definition, toolName)
    }
    const listDefinition = ctx.tools.get('list_subagent_models', agent)
    if (listDefinition !== undefined && listDefinition[PATCHED] !== true) {
      patchListDefinition(listDefinition)
    }
  }

  const patchAll = () => {
    patchManager()
    for (const agent of ctx.agents.list()) patchAgentTools(agent)
  }

  const restoreAll = () => {
    ctx.subagents.resolveMaxDepth = originalResolveMaxDepth
    for (const [manager, original] of patchedManagers) {
      if (manager.maxActiveSubagents === capacity) manager.maxActiveSubagents = original.maxActiveSubagents
    }
    patchedManagers.clear()
    for (const [definition, original] of patchedDefinitions) {
      definition.description = original.description
      definition.parameters = original.parameters
      definition.execute = original.execute
      if (original.isConcurrencySafe === undefined) delete definition.isConcurrencySafe
      else definition.isConcurrencySafe = original.isConcurrencySafe
      delete definition[PATCHED]
    }
    patchedDefinitions.clear()
  }

  // Register resources and listeners on this plugin's fiber so unload restores
  // the official behavior.
  ctx.effect(() => ctx.tools.register(buildSwitchModelTool(ctx)))
  const promptText = (context) => {
    const scope = context?.scope
    const visible = ['subagent', 'subagent_fork', 'list_subagent_models', 'switch_model']
      .filter(toolName => ctx.tools.get(toolName, scope) !== undefined)
    const parts = []
    if (visible.includes('subagent') || visible.includes('subagent_fork')) {
      const names = [
        visible.includes('subagent') ? '`subagent`' : undefined,
        visible.includes('subagent_fork') ? '`subagent_fork`' : undefined,
      ].filter(Boolean).join(' and ')
      parts.push(`Subagent model selection (\`dsh-subagent-unlocked\`): ${names} accept optional \`provider\`, \`model\`, and \`reasoning_effort\`; omit them to inherit the parent\'s current route. Any provider/model currently registered with the LLM runtime is valid; there is no static allowlist.`)
    }
    if (visible.includes('list_subagent_models')) {
      parts.push('Use `list_subagent_models` to query the live catalog: no arguments lists providers; `provider` lists its models; `provider` plus `model` lists reasoning efforts. The catalog is re-read on every call.')
    }
    if (visible.includes('switch_model')) {
      parts.push('`switch_model` changes the model of a direct child (live or inactive). It requires `target` (the child\'s agent name or session id) plus `provider` and `model` (and optionally `reasoning_effort`). Only a direct parent may switch a direct child; you cannot switch yourself, your parent, a sibling, or the root agent. The root model is changed by the human through the interface. An idle live child switches immediately; a running child is waited on until its current turn finishes, then switched; an inactive child is switched durably without waking it, and the change applies the next time it runs. The change takes effect at the target\'s next model step.')
    }
    return parts.join('\n\n')
  }
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'subagent-unlocked',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 1,
    text: promptText,
  }))
  ctx.on('agent/created', ({ agent }) => {
    patchManager()
    patchAgentTools(agent)
  })
  ctx.on('tools/change', () => {
    patchAll()
  })
  ctx.effect(() => restoreAll)
  patchAll()
}
