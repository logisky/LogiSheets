import {describe, expect, it} from 'vitest'
import type {TempFieldFacets, TempPropChange} from 'logisheets-web'
import {fieldDiff, policyDiff, policyName} from './prop-diff'

const field = (
    id: number,
    name: string,
    more: Partial<TempFieldFacets> = {}
): TempFieldFacets => ({
    id,
    name,
    kind: 'unspecified',
    required: false,
    unique: false,
    writePolicy: 'inherit',
    ...more,
})

describe('fieldDiff', () => {
    it('matches fields by id: a rename is a change, not remove + add', () => {
        const d = fieldDiff(
            [field(1, 'k'), field(2, 'v'), field(3, 'gone')],
            [
                field(1, 'k'),
                field(2, 'qty', {kind: 'number', required: true}),
                field(4, 'new'),
            ]
        )
        expect(d).toEqual([
            {
                kind: 'changed',
                name: 'qty',
                from: 'v',
                facets: [
                    {facet: 'kind', before: 'unspecified', after: 'number'},
                    {facet: 'required', before: false, after: true},
                ],
            },
            {kind: 'added', name: 'new', field: field(4, 'new')},
            {kind: 'removed', name: 'gone', field: field(3, 'gone')},
        ])
    })

    it('treats an absent and an unset optional facet alike', () => {
        const d = fieldDiff(
            [field(1, 'k')],
            [field(1, 'k', {description: undefined})]
        )
        expect(d).toEqual([])
    })
})

describe('policyDiff', () => {
    it('lists the default and each operation whose policy moved', () => {
        const p = {
            fromPolicy: 'all',
            toPolicy: 'ownerOnly',
            fromPermissions: {},
            toPermissions: {removeBlock: 'ownerOnly', cellInput: undefined},
        } as unknown as TempPropChange
        expect(policyDiff(p)).toEqual([
            {op: 'default', before: 'all', after: 'ownerOnly'},
            {op: 'removeBlock', before: undefined, after: 'ownerOnly'},
        ])
        expect(policyName(undefined)).toBe('inherit')
    })
})
