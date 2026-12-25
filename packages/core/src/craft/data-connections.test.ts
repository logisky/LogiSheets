import {describe, expect, it} from 'vitest'
import {
    makeDataConnections,
    QueryLedger,
    type DataConnectionInfo,
    type DataConnectionsBackend,
} from './data-connections'

const conn = (over: Partial<DataConnectionInfo> = {}): DataConnectionInfo => ({
    id: 'c1',
    name: 'Sales',
    kind: 'postgres',
    host: 'db.internal',
    port: 5432,
    database: 'sales',
    user: 'admin',
    sslMode: 'require',
    hasPassword: true,
    ...over,
})

const backend = (
    list: () => Promise<DataConnectionInfo[]>
): DataConnectionsBackend =>
    ({
        list,
        query: async () => ({columns: [], rows: [[1], [2]], truncated: true}),
    }) as unknown as DataConnectionsBackend

describe('a recorded query', () => {
    it('is what ran, without the host, the user or a secret', async () => {
        const ledger = new QueryLedger()
        const db = makeDataConnections(
            backend(async () => [conn()]),
            () => {},
            ledger
        )
        const {queryId} = await db.query('c1', 'SELECT $1', {params: [7]})
        const {at, ...rest} = ledger.vouch({kind: 'sql', queryId})
        expect(at).toBeTypeOf('number')
        expect(rest).toEqual({
            kind: 'sql',
            name: 'Sales',
            system: 'postgres',
            location: 'sales',
            statement: 'SELECT $1',
            params: '[7]',
            rowCount: 2,
            truncated: true,
            observed: true,
        })
    })

    it('names a sqlite file, not the folders it is in', async () => {
        const ledger = new QueryLedger()
        const file = conn({kind: 'sqlite', database: '/Users/me/x/shop.db'})
        const db = makeDataConnections(
            backend(async () => [file]),
            () => {},
            ledger
        )
        const {queryId} = await db.query('c1', 'SELECT 1')
        expect(ledger.vouch({kind: 'sql', queryId}).location).toBe('shop.db')
    })

    it('does not fail because the connection could not be named', async () => {
        const db = makeDataConnections(
            backend(async () => Promise.reject(new Error('no'))),
            () => {},
            new QueryLedger()
        )
        expect((await db.query('c1', 'SELECT 1')).queryId).toBeDefined()
    })

    it('is forgotten oldest first', () => {
        const ledger = new QueryLedger(1)
        const a = ledger.record({kind: 'sql', statement: 'a'})
        const b = ledger.record({kind: 'sql', statement: 'b'})
        expect(ledger.vouch({kind: 'sql', queryId: a}).observed).toBeUndefined()
        expect(ledger.vouch({kind: 'sql', queryId: b}).observed).toBe(true)
    })
})
