import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'
import {
  formatEfforts,
  formatModel,
  formatProvider,
  isDirectChildHeader,
  parseModelSelection,
  readLimits,
  withModelParameters,
} from '../lib/core.js'

function makeSignal() {
  const controller = new AbortController()
  return controller.signal
}

function officialDelegationDefinition(name) {
  return {
    name,
    description: `Official ${name} description.`,
    parameters: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        description: { type: 'string' },
        prompt: { type: 'string' },
        name: { type: 'string' },
        agent_preset: { type: 'string', enum: ['standard'] },
      },
      required: ['description', 'prompt'],
    },
    output: {
      schema: { type: 'object', properties: {} },
      render: () => [{ type: 'text', text: 'started' }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      throw new Error('official execute must not run')
    },
  }
}

function officialListDefinition() {
  return {
    name: 'list_subagent_models',
    description: 'Official list.',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string' },
        model: { type: 'string' },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      throw new Error('official list execute must not run')
    },
  }
}

function makeAgent(id, header = {}) {
  return {
    id,
    status: 'idle',
    session: { header },
    model: {
      selected: [],
      current: () => undefined,
      select(selection) { this.selected.push(selection) },
    },
    whenIdle: () => Promise.resolve(),
  }
}

function makeHarness() {
  const root = makeAgent('root', { origin: 'user' })
  const child = makeAgent('child', { origin: 'subagent', parentSession: 'root' })
  const grandchild = makeAgent('grandchild', { origin: 'subagent', parentSession: 'child' })
  const sibling = makeAgent('sibling', { origin: 'subagent', parentSession: 'root' })
  const agents = new Map([
    [root.id, root],
    [child.id, child],
    [grandchild.id, grandchild],
    [sibling.id, sibling],
  ])
  root._tools = new Map([
    ['subagent', officialDelegationDefinition('subagent')],
    ['subagent_fork', officialDelegationDefinition('subagent_fork')],
    ['list_subagent_models', officialListDefinition()],
  ])

  const listeners = new Map()
  const disposers = []
  const registered = []
  const sections = []
  const activated = []
  const resolveCalls = []
  const persistedSessions = new Map([
    ['cold', { header: { origin: 'subagent', parentSession: 'root' }, events: [] }],
    ['cold-grandchild', { header: { origin: 'subagent', parentSession: 'child' }, events: [] }],
    ['child', { header: { origin: 'subagent', parentSession: 'root' }, events: [] }],
  ])
  const persistenceCalls = []
  const sessionPersistence = {
    async stat(id) {
      const entry = persistedSessions.get(id)
      return entry === undefined ? undefined : { header: entry.header, revision: String(entry.events.length) }
    },
    async open(id, access) {
      persistenceCalls.push({ id, access })
      const entry = persistedSessions.get(id)
      if (entry === undefined) throw new Error(`session "${id}" not found`)
      if (access === 'write' && entry.owned === true) {
        const error = new Error(`session "${id}" is already owned by an active write handle`)
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      if (access === 'write') entry.owned = true
      return {
        id,
        header: entry.header,
        access,
        async read(offset = 0, length) {
          const end = length === undefined ? undefined : offset + length
          return { eventState: 'shared-frozen', events: entry.events.slice(offset, end) }
        },
        async append(events) {
          entry.events.push(...events.map(event => structuredClone(event)))
        },
        async flush() { entry.flushed = true },
        async close() {
          entry.closed = true
          if (access === 'write') entry.owned = false
        },
      }
    },
  }
  const modelCatalog = {
    providers: [
      { id: 'p1', name: 'P1' },
      { id: 'p2', name: 'P2' },
    ],
    models: {
      p1: [{ id: 'm1', name: 'M1', description: 'first' }, { id: 'm2', name: 'M2' }],
      p2: [{ id: 'm9', name: 'M9' }],
    },
    info: {
      p1: {
        m1: {
          id: 'm1',
          name: 'M1',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High', description: 'deep' },
            ],
          },
        },
      },
    },
  }

  const subagents = {
    manager: { maxActiveSubagents: () => 64 },
    resolveMaxDepth(configured) { return configured ?? 5 },
    async startActivation(request) {
      activated.push(request)
      return { name: 'agent-1' }
    },
    async resolveName(_caller, name) {
      return name === 'lead' ? root.id : name
    },
    rootOf(agent) {
      return agent.id === 'alien' ? { id: 'alien-root' } : root
    },
  }

  const llm = {
    listProviders() { return modelCatalog.providers },
    async listModels(provider) { return modelCatalog.models[provider] ?? [] },
    async resolveModelInfo(provider, model) {
      const info = modelCatalog.info[provider]?.[model]
      if (info === undefined) throw new Error(`unknown model ${provider}/${model}`)
      return info
    },
    async resolveCallConfig(selection) {
      resolveCalls.push(selection)
      if (selection.provider === 'bad') throw new Error('bad route')
    },
  }

  const tools = {
    registered,
    get(toolName, agent) {
      return agent?._tools?.get(toolName) ?? registered.find(definition => definition.name === toolName)
    },
    register(definition) {
      registered.push(definition)
      return () => {
        const index = registered.indexOf(definition)
        if (index !== -1) registered.splice(index, 1)
      }
    },
  }

  const systemPrompt = {
    sections,
    getSectionOrder: () => 100,
    section(section) {
      sections.push(section)
      return () => {
        const index = sections.indexOf(section)
        if (index !== -1) sections.splice(index, 1)
      }
    },
  }

  const ctx = {
    tools,
    subagents,
    systemPrompt,
    llm,
    get(name) {
      return name === 'sessionPersistence' ? sessionPersistence : undefined
    },
    agents: {
      list: () => [root, child, grandchild, sibling],
      get: id => agents.get(id),
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener))
      }
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
  }

  return {
    ctx,
    root,
    child,
    grandchild,
    sibling,
    agents,
    registered,
    sections,
    activated,
    resolveCalls,
    listeners,
    disposers,
    modelCatalog,
    subagents,
    persistedSessions,
    persistenceCalls,
  }
}

test('core schema and model field helpers', () => {
  const original = officialDelegationDefinition('subagent').parameters
  const patched = withModelParameters(original)
  assert.deepEqual(patched.required, ['description', 'prompt'])
  assert.equal(patched.properties.agent_preset.enum[0], 'standard')
  assert.equal(patched.properties.provider.type, 'string')
  assert.equal(patched.properties.model.type, 'string')
  assert.equal(patched.properties.reasoning_effort.type, 'string')
  assert.equal(original.properties.provider, undefined)
  assert.throws(() => withModelParameters({ type: 'string' }), /unexpected shape/)

  assert.equal(parseModelSelection({}), undefined)
  const omittedEffort = parseModelSelection({ provider: 'p', model: 'm' })
  assert.equal(omittedEffort.reasoningEffort, undefined)
  assert.equal(Object.hasOwn(omittedEffort, 'reasoningEffort'), true)
  assert.deepEqual(
    parseModelSelection({ provider: 'p', model: 'm', reasoning_effort: 'high' }),
    { provider: 'p', model: 'm', reasoningEffort: 'high' },
  )
  assert.throws(() => parseModelSelection({ provider: 'p' }), /provider and model/)
  assert.throws(() => parseModelSelection({ reasoning_effort: 'high' }), /reasoning_effort requires both/)
  assert.throws(() => parseModelSelection({ provider: '', model: 'm' }), /non-empty/)
  assert.throws(() => parseModelSelection({ provider: 'p', model: 'm', reasoning_effort: '' }), /reasoning_effort/)

  assert.equal(isDirectChildHeader({ origin: 'subagent', parentSession: 'root' }, 'root'), true)
  assert.equal(isDirectChildHeader({ origin: 'subagent', parentSession: 'child' }, 'root'), false)
  assert.equal(isDirectChildHeader({ origin: 'user' }, 'root'), false)

  assert.equal(formatProvider({ id: 'p', name: 'P' }), 'p — P')
  assert.equal(formatModel('p', { id: 'm', name: 'M', description: 'desc' }), 'p/m — M: desc')
  assert.equal(formatEfforts({ reasoning: { efforts: [], defaultEffort: 'x' } }), '(no advertised reasoning efforts)')
  assert.match(
    formatEfforts({ reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] } }),
    /high \(default\) — High/,
  )
  assert.deepEqual(readLimits({}), { maxDepth: undefined, maxActiveSubagents: undefined })
  assert.throws(() => readLimits({ maxDepth: -1 }), /maxDepth/)
  assert.throws(() => readLimits({ maxActiveSubagents: 0 }), /maxActiveSubagents/)
})

test('apply patches tools, caps, prompt, and switch model registration', () => {
  const h = makeHarness()
  apply(h.ctx, {})

  const spawn = h.root._tools.get('subagent')
  const fork = h.root._tools.get('subagent_fork')
  const list = h.root._tools.get('list_subagent_models')
  assert.equal(spawn.parameters.properties.provider.type, 'string')
  assert.equal(fork.parameters.properties.provider.type, 'string')
  assert.match(spawn.description, /list_subagent_models/)
  assert.match(fork.description, /switch_model/)
  assert.match(list.description, /live LLM catalog/)

  assert.equal(h.registered.length, 1)
  assert.equal(h.registered[0].name, 'switch_model')
  assert.equal(h.sections.length, 1)
  const rootPrompt = h.sections[0].text({ scope: h.root })
  assert.match(rootPrompt, /`subagent` and `subagent_fork`/)
  assert.match(rootPrompt, /switch_model/)
  assert.match(rootPrompt, /direct child \(live or inactive\)/)
  const bareAgent = makeAgent('bare', {})
  bareAgent._tools = new Map()
  const barePrompt = h.sections[0].text({ scope: bareAgent })
  assert.doesNotMatch(barePrompt, /`subagent` and `subagent_fork`/)
  assert.doesNotMatch(barePrompt, /list_subagent_models/)
  assert.match(barePrompt, /switch_model/)
  assert.equal(h.subagents.resolveMaxDepth(5), undefined)
  assert.equal(h.subagents.resolveMaxDepth('provider-managed'), undefined)
  assert.equal(h.subagents.manager.maxActiveSubagents(), Number.MAX_SAFE_INTEGER)
})

test('apply honours optional caps and restores everything on dispose', () => {
  const h = makeHarness()
  const originalResolve = h.subagents.resolveMaxDepth
  const originalCapacity = h.subagents.manager.maxActiveSubagents
  const spawn = h.root._tools.get('subagent')
  const originalExecute = spawn.execute
  apply(h.ctx, { maxDepth: 7, maxActiveSubagents: 5 })
  assert.equal(h.subagents.resolveMaxDepth(0), 7)
  assert.equal(h.subagents.resolveMaxDepth('provider-managed'), undefined)
  assert.equal(h.subagents.manager.maxActiveSubagents(), 5)
  for (const dispose of [...h.disposers].reverse()) dispose()
  assert.equal(h.subagents.resolveMaxDepth, originalResolve)
  assert.equal(h.subagents.manager.maxActiveSubagents, originalCapacity)
  assert.equal(spawn.execute, originalExecute)
  assert.equal(spawn.parameters.properties.provider, undefined)
  assert.equal(h.registered.length, 0)
  assert.equal(h.sections.length, 0)
})

test('patched delegation tools preflight and pass arbitrary model routes', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const signal = makeSignal()
  const spawn = h.root._tools.get('subagent')
  const result = await spawn.execute({
    description: 'task',
    prompt: 'do the work',
    provider: 'p2',
    model: 'm9',
    reasoning_effort: 'low',
    agent_preset: 'standard',
    cwd: '/tmp',
    name: 'worker',
  }, { agent: h.root, signal })
  assert.deepEqual(result, { kind: 'activation', name: 'agent-1' })
  assert.equal(h.resolveCalls.length, 1)
  assert.deepEqual(h.resolveCalls[0], { provider: 'p2', model: 'm9', reasoningEffort: 'low' })
  assert.equal(h.activated[0].provider, 'spawn')
  assert.deepEqual(h.activated[0].agentOptions, { provider: 'p2', model: 'm9', reasoningEffort: 'low' })
  assert.equal(h.activated[0].agentPreset, 'standard')
  assert.equal(h.activated[0].cwd, '/tmp')
  assert.equal(h.activated[0].name, 'worker')
  assert.equal(h.activated[0].maxDepth, undefined)

  await h.root._tools.get('subagent_fork').execute({
    description: 'forked',
    prompt: 'continue',
    provider: 'p2',
    model: 'm9',
  }, { agent: h.root, signal })
  assert.equal(h.activated[1].provider, 'fork')
  assert.equal(h.activated[1].agentOptions.provider, 'p2')
  assert.equal(h.activated[1].agentOptions.model, 'm9')
  assert.equal(Object.hasOwn(h.activated[1].agentOptions, 'reasoningEffort'), true)
  assert.equal(h.activated[1].agentOptions.reasoningEffort, undefined)
  assert.equal(Object.hasOwn(h.resolveCalls[1], 'reasoningEffort'), false)

  await spawn.execute({ description: 'inherit', prompt: 'inherit route' }, { agent: h.root, signal })
  assert.equal(h.activated[2].agentOptions, undefined)
  assert.equal(h.resolveCalls.length, 2)

  // Explicitly selecting the parent's own route without an effort must clear
  // an inherited effort, not leave the parent's reasoning level in place.
  await spawn.execute({
    description: 'same route',
    prompt: 'same route, default effort',
    provider: 'p1',
    model: 'm1',
  }, { agent: h.root, signal })
  const sameRoute = h.activated[3].agentOptions
  assert.equal(Object.hasOwn(sameRoute, 'reasoningEffort'), true)
  assert.equal(sameRoute.reasoningEffort, undefined)
  assert.equal(Object.hasOwn(h.resolveCalls[2], 'reasoningEffort'), false)
  assert.equal(h.resolveCalls.length, 3)

  await assert.rejects(
    spawn.execute({ description: 'bad', prompt: 'bad', provider: 'p2' }, { agent: h.root, signal }),
    /provider and model/,
  )
  await assert.rejects(
    spawn.execute({ description: 'bad', prompt: 'bad', reasoning_effort: 'low' }, { agent: h.root, signal }),
    /reasoning_effort requires both/,
  )
  await assert.rejects(
    spawn.execute({ description: 'bad', prompt: 'bad', agent_preset: 'other' }, { agent: h.root, signal }),
    /agent_preset must be one of/,
  )
  assert.equal(h.activated.length, 4)
})

test('agent_preset stays gated by the original tool schema', async () => {
  const h = makeHarness()
  delete h.root._tools.get('subagent').parameters.properties.agent_preset
  apply(h.ctx, {})
  await assert.rejects(
    h.root._tools.get('subagent').execute({
      description: 'bad',
      prompt: 'bad',
      agent_preset: 'standard',
    }, { agent: h.root, signal: makeSignal() }),
    /agent_preset selection is disabled/,
  )
  assert.equal(h.activated.length, 0)
})

test('patched list tool queries the live catalog on every call', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const list = h.root._tools.get('list_subagent_models')
  const exec = { signal: makeSignal() }

  assert.equal(await list.execute({}, exec), 'p1 — P1\np2 — P2')
  assert.equal(await list.execute({ provider: 'p1' }, exec), 'p1/m1 — M1: first\np1/m2 — M2')
  const detail = await list.execute({ provider: 'p1', model: 'm1' }, exec)
  assert.match(detail, /p1\/m1 — M1/)
  assert.match(detail, /low — Low/)
  assert.match(detail, /high \(default\) — High: deep/)

  h.modelCatalog.providers.push({ id: 'p3', name: 'P3' })
  h.modelCatalog.models.p1.push({ id: 'm3', name: 'M3' })
  assert.equal(await list.execute({}, exec), 'p1 — P1\np2 — P2\np3 — P3')
  assert.match(await list.execute({ provider: 'p1' }, exec), /p1\/m3 — M3/)
  await assert.rejects(list.execute({ model: 'm1' }, exec), /`model` requires `provider`/)
  await assert.rejects(list.execute({ provider: 'nope' }, exec), /not registered/)
})

test('switch_model is direct-parent-only and validates before select', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const switchTool = h.registered.find(definition => definition.name === 'switch_model')
  const exec = caller => ({ agent: caller, signal: makeSignal() })

  const switched = await switchTool.execute({
    target: 'child',
    provider: 'p2',
    model: 'm9',
    reasoning_effort: 'low',
  }, exec(h.root))
  assert.match(switched, /Changed child to p2\/m9/)
  assert.deepEqual(h.child.model.selected, [{ provider: 'p2', model: 'm9', reasoningEffort: 'low' }])

  await assert.rejects(
    switchTool.execute({ target: 'child', provider: 'p2', model: 'm9' }, exec(h.child)),
    /own model/,
  )
  await assert.rejects(
    switchTool.execute({ target: 'lead', provider: 'p2', model: 'm9' }, exec(h.root)),
    /own model/,
  )
  await assert.rejects(
    switchTool.execute({ target: 'grandchild', provider: 'p2', model: 'm9' }, exec(h.root)),
    /direct child/,
  )
  await assert.rejects(
    switchTool.execute({ target: 'sibling', provider: 'p2', model: 'm9' }, exec(h.child)),
    /direct child/,
  )
  await assert.rejects(
    switchTool.execute({ target: 'cold-grandchild', provider: 'p2', model: 'm9' }, exec(h.root)),
    /direct child/,
  )
  await assert.rejects(
    switchTool.execute({ target: 'missing', provider: 'p2', model: 'm9' }, exec(h.root)),
    /not found/,
  )
  const selectedBefore = h.child.model.selected.length
  await assert.rejects(
    switchTool.execute({ target: 'child', provider: 'bad', model: 'm9' }, exec(h.root)),
    /bad route/,
  )
  assert.equal(h.child.model.selected.length, selectedBefore)
  await assert.rejects(
    switchTool.execute({ target: 'child', provider: 'p2' }, exec(h.root)),
    /provider and model/,
  )
  await assert.rejects(
    switchTool.execute({ provider: 'p2', model: 'm9' }, exec(h.root)),
    /`target`/,
  )
})

test('switch_model persists a durable selection for an inactive direct child without waking it', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const switchTool = h.registered.find(definition => definition.name === 'switch_model')
  const cold = h.persistedSessions.get('cold')
  cold.events.push({
    type: 'turn/start',
    seq: 0,
    time: 1,
    data: {},
  })

  const message = await switchTool.execute({
    target: 'cold',
    provider: 'p2',
    model: 'm9',
    reasoning_effort: 'low',
  }, { agent: h.root, signal: makeSignal() })

  assert.match(message, /Changed cold to p2\/m9/)
  assert.match(message, /inactive/)
  const stored = cold.events.at(-1)
  assert.equal(stored.type, 'model/selection')
  assert.equal(stored.seq, 1)
  assert.equal(stored.data.provider, 'p2')
  assert.equal(stored.data.model, 'm9')
  assert.equal(stored.data.reasoningEffort, 'low')
  assert.equal(Object.hasOwn(stored.data, 'reasoningEffort'), true)
  assert.equal(cold.flushed, true)
  assert.equal(cold.closed, true)
  assert.equal(cold.owned, false)
  assert.equal(h.ctx.agents.get('cold'), undefined)
  assert.equal(h.persistenceCalls.at(-1).access, 'write')

  const second = await switchTool.execute({
    target: 'cold',
    provider: 'p1',
    model: 'm1',
  }, { agent: h.root, signal: makeSignal() })
  assert.match(second, /Changed cold to p1\/m1/)
  const storedSecond = cold.events.at(-1)
  assert.equal(storedSecond.seq, 2)
  assert.equal(Object.hasOwn(storedSecond.data, 'reasoningEffort'), false)
})

test('switch_model waits for a running live child to finish before selecting', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const switchTool = h.registered.find(definition => definition.name === 'switch_model')
  h.child.status = 'running'
  let releaseIdle
  h.child.whenIdle = () => new Promise(resolve => { releaseIdle = resolve })

  const pending = switchTool.execute({
    target: 'child',
    provider: 'p2',
    model: 'm9',
  }, { agent: h.root, signal: makeSignal() })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(h.child.model.selected.length, 0)

  h.child.status = 'idle'
  releaseIdle()
  const message = await pending
  assert.match(message, /Changed child to p2\/m9/)
  assert.match(message, /running turn finished first/)
  assert.deepEqual(h.child.model.selected, [{ provider: 'p2', model: 'm9', reasoningEffort: undefined }])
})

test('switch_model stops waiting when its caller is cancelled', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const switchTool = h.registered.find(definition => definition.name === 'switch_model')
  h.child.status = 'running'
  h.child.whenIdle = () => new Promise(() => {})
  const controller = new AbortController()
  const pending = switchTool.execute({
    target: 'child',
    provider: 'p2',
    model: 'm9',
  }, { agent: h.root, signal: controller.signal })
  await new Promise(resolve => setTimeout(resolve, 10))
  controller.abort(new Error('caller cancelled'))
  await assert.rejects(pending, /caller cancelled/)
  assert.equal(h.child.model.selected.length, 0)
})

test('switch_model falls back to durable storage when the target is disposed during preflight', async () => {
  const h = makeHarness()
  apply(h.ctx, {})
  const switchTool = h.registered.find(definition => definition.name === 'switch_model')
  const originalResolve = h.ctx.llm.resolveCallConfig
  h.ctx.llm.resolveCallConfig = async (selection, signal) => {
    h.agents.delete('child')
    return originalResolve(selection, signal)
  }
  const message = await switchTool.execute({
    target: 'child',
    provider: 'p2',
    model: 'm9',
  }, { agent: h.root, signal: makeSignal() })
  assert.match(message, /Changed child to p2\/m9/)
  assert.equal(h.child.model.selected.length, 0)
  const stored = h.persistedSessions.get('child').events.at(-1)
  assert.equal(stored.type, 'model/selection')
  assert.equal(stored.seq, 0)
  assert.equal(stored.data.provider, 'p2')
})

test('patch aborts loudly on an unexpected official tool shape', () => {
  const h = makeHarness()
  const broken = { name: 'subagent', description: 'changed', parameters: { type: 'string' }, execute: async () => {} }
  h.root._tools.set('subagent', broken)
  assert.throws(() => apply(h.ctx, {}), /unexpected shape/)
})
