import { describe, expect, it } from 'vitest'
import { type LogbookScope, sanitizeLogbook } from './logbook.js'

// light.porch + binary_sensor.kitchen_motion + automation.porch_at_dusk are readable.
// person.alex, lock.front_door, binary_sensor.bedroom_motion exist but are withheld.
const READABLE = new Set([
  'light.porch',
  'binary_sensor.kitchen_motion',
  'automation.porch_at_dusk',
])
const scope: LogbookScope = {
  isReadable: (id) => READABLE.has(id),
  domains: new Set(['light', 'binary_sensor', 'automation', 'person', 'lock']),
}
const clean = (entries: unknown[]) => sanitizeLogbook(entries, scope)

describe('sanitizeLogbook: which entries survive', () => {
  it('keeps an entry about a readable entity', () => {
    const e = { when: 't', name: 'Porch', entity_id: 'light.porch', state: 'on' }
    expect(clean([e])).toEqual([e])
  })

  it('drops entries about withheld entities', () => {
    expect(
      clean([
        { when: 't', name: 'Alex', entity_id: 'person.alex', state: 'not_home' },
        { when: 't', name: 'Front Door', entity_id: 'lock.front_door', state: 'unlocked' },
      ]),
    ).toEqual([])
  })

  it('drops entries tied to no entity (nothing to check them against)', () => {
    expect(
      clean([
        { when: 't', name: 'Home Assistant', message: 'started', domain: 'homeassistant' },
        { when: 't', name: 'Note', message: 'Alex left', entity_id: null },
      ]),
    ).toEqual([])
  })

  it('drops an entity the catalog has never seen', () => {
    expect(clean([{ when: 't', entity_id: 'light.added_since_refresh', state: 'on' }])).toEqual([])
  })

  it('tolerates junk rows', () => {
    expect(clean([null, 'x', 7, [], { entity_id: 42 }])).toEqual([])
  })
})

describe('sanitizeLogbook: which fields survive', () => {
  it('drops keys outside the allowlist', () => {
    const [e] = clean([
      { when: 't', entity_id: 'light.porch', state: 'on', device_id: 'abc', extra: { a: 1 } },
    ])
    expect(e).toEqual({ when: 't', entity_id: 'light.porch', state: 'on' })
  })

  it('keeps the full cause when it names a readable entity', () => {
    const entry = {
      when: 't',
      entity_id: 'light.porch',
      state: 'on',
      context_event_type: 'automation_triggered',
      context_domain: 'automation',
      context_entity_id: 'automation.porch_at_dusk',
      context_entity_id_name: 'Porch at dusk',
      context_name: 'Porch at dusk',
      context_source: 'state of binary_sensor.kitchen_motion',
    }
    expect(clean([entry])).toEqual([entry])
  })

  it('removes the whole cause when it names a withheld entity', () => {
    const [e] = clean([
      {
        when: 't',
        entity_id: 'light.porch',
        state: 'on',
        context_user_id: 'u1',
        context_entity_id: 'person.alex',
        context_entity_id_name: 'Alex',
        context_state: 'home',
        context_name: 'Alex',
        context_message: 'arrived',
        context_event_type: 'x',
        context_domain: 'person',
      },
    ])
    expect(e).toEqual({ when: 't', entity_id: 'light.porch', state: 'on', context_user_id: 'u1' })
  })

  it('with no causing entity, keeps only the structural cause', () => {
    const [e] = clean([
      {
        when: 't',
        entity_id: 'light.porch',
        state: 'on',
        context_event_type: 'call_service',
        context_domain: 'light',
        context_service: 'turn_on',
        context_name: "Alex's phone",
        context_message: 'sent a command',
      },
    ])
    expect(e).toEqual({
      when: 't',
      entity_id: 'light.porch',
      state: 'on',
      context_event_type: 'call_service',
      context_domain: 'light',
      context_service: 'turn_on',
    })
  })
})

describe('sanitizeLogbook: free text', () => {
  const automation = (text: string) => ({
    when: 't',
    name: 'Porch at dusk',
    entity_id: 'automation.porch_at_dusk',
    message: `triggered by ${text}`,
    source: text,
  })

  it('keeps text that mentions only readable entities', () => {
    const e = automation('state of binary_sensor.kitchen_motion')
    expect(clean([e])).toEqual([e])
  })

  it('drops text that mentions a withheld entity, and keeps the entry', () => {
    const [e] = clean([automation('state of binary_sensor.bedroom_motion')])
    expect(e).toEqual({ when: 't', name: 'Porch at dusk', entity_id: 'automation.porch_at_dusk' })
  })

  it('drops text that mentions an unknown entity in a known domain', () => {
    const [e] = clean([automation('state of binary_sensor.added_since_refresh')])
    expect(e).not.toHaveProperty('message')
    expect(e).not.toHaveProperty('source')
  })

  it('catches a withheld id whatever its case or surrounding punctuation', () => {
    for (const text of [
      'PERSON.ALEX arrived',
      '(Lock.Front_Door)',
      'x=person.alex;',
      'person.alex.',
    ]) {
      const [e] = clean([automation(text)])
      expect(e, text).not.toHaveProperty('message')
      expect(e, text).not.toHaveProperty('source')
    }
  })

  it('catches a withheld id inside a longer dotted chain (template syntax)', () => {
    for (const text of [
      'states.person.alex.state changed',
      'a.person.alex',
      'person.alex.attributes.latitude',
      'light.porch.person.alex',
    ]) {
      const [e] = clean([automation(text)])
      expect(e, text).not.toHaveProperty('message')
    }
  })

  it('keeps a chain that only names readable entities', () => {
    const e = automation('states.light.porch.state is on')
    expect(clean([e])).toEqual([e])
  })

  it('ignores lookalikes that are not entity ids', () => {
    const e = automation('time pattern, see v1.2 notes at example.com (e.g. 21.5 degrees)')
    expect(clean([e])).toEqual([e])
  })

  it('drops a text field that is not a string', () => {
    const [e] = clean([{ when: 't', entity_id: 'light.porch', message: { nested: 'person.alex' } }])
    expect(e).toEqual({ when: 't', entity_id: 'light.porch' })
  })

  it('applies the same rule to text inside a kept cause', () => {
    const [e] = clean([
      {
        when: 't',
        entity_id: 'light.porch',
        context_entity_id: 'automation.porch_at_dusk',
        context_message: 'triggered by state of lock.front_door',
        context_source: 'state of lock.front_door',
      },
    ])
    expect(e).toEqual({
      when: 't',
      entity_id: 'light.porch',
      context_entity_id: 'automation.porch_at_dusk',
    })
  })
})
