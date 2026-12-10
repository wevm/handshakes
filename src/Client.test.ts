/** @module Resolves access tokens through stored grants and the device grant, against a local Better Auth server. */
import { Client, Grant, Source, Store } from 'handshakes'
import { Policy, Resource, Server as ExchangeServer } from 'handshakes/server'
import { Issuer } from 'handshakes/test'
import * as Http from '../test/Http.js'
import * as Server from '../test/Server.js'

let server: Server.create.ReturnType

beforeAll(async () => {
  server = await Server.create()
})

afterAll(async () => {
  await server.close()
})

/** Returns a client of the local server that approves each device code as the test user. */
function create(options: Partial<Client.create.Options> = {}) {
  const approvals: Promise<void>[] = []
  const client = Client.create({
    clientId: server.clientId,
    // No source detects in an empty environment, also in CI.
    env: {},
    interactive: true,
    issuer: server.url,
    onDeviceCode: (code) => approvals.push(server.approve(code.userCode)),
    scope: 'openid email offline_access',
    ...options,
  })
  return { approvals, client }
}

/** Returns the status of a userinfo request with `accessToken`. */
async function userinfo(accessToken: string): Promise<number> {
  const response = await fetch(`${server.url}/oauth2/userinfo`, {
    headers: { authorization: `Bearer ${accessToken}` },
  })
  return response.status
}

describe('authorize', () => {
  test('runs the device grant and stores the grant', async () => {
    const store = Store.memory()
    const { approvals, client } = create({ store })

    const grant = await client.authorize()

    expect(approvals.length).toMatchInlineSnapshot(`1`)
    expect(grant.scope).toMatchInlineSnapshot(`"openid email offline_access"`)
    expect(grant.refreshToken).toEqual(expect.any(String))
    expect(await userinfo(grant.accessToken)).toMatchInlineSnapshot(`200`)
    expect(
      (await store.get(Grant.key({ clientId: server.clientId, issuer: server.url })))?.accessToken,
    ).toBe(grant.accessToken)
  })
})

describe('token', () => {
  test('runs the device grant when interactive and no grant is stored', async () => {
    const { approvals, client } = create()

    const token = await client.token()

    expect(approvals.length).toMatchInlineSnapshot(`1`)
    expect(token.method).toMatchInlineSnapshot(`"grant"`)
    expect(token.type).toMatchInlineSnapshot(`"Bearer"`)
  })

  test('returns the stored grant of another client with the same store', async () => {
    const store = Store.memory()
    const grant = await create({ store }).client.authorize()
    const { approvals, client } = create({ interactive: false, store })

    const token = await client.token()

    expect(token.value).toBe(grant.accessToken)
    expect(approvals.length).toMatchInlineSnapshot(`0`)
  })

  test('refreshes an expiring grant, and the server rejects the old refresh token', async () => {
    const store = Store.memory()
    const key = Grant.key({ clientId: server.clientId, issuer: server.url })
    const grant = await create({ store }).client.authorize()
    await store.set(key, { ...grant, expiresAt: Date.now() })
    const { client } = create({ interactive: false, store })

    const token = await client.token()

    const refreshed = await store.get(key)
    expect(token.value).not.toBe(grant.accessToken)
    expect(refreshed?.refreshToken).not.toBe(grant.refreshToken)
    expect(await userinfo(token.value)).toMatchInlineSnapshot(`200`)

    const reuse = await fetch(`${server.url}/oauth2/token`, {
      body: new URLSearchParams({
        client_id: server.clientId,
        grant_type: 'refresh_token',
        refresh_token: grant.refreshToken!,
      }),
      method: 'POST',
    })
    expect(reuse.status).toMatchInlineSnapshot(`400`)
  })

  test('throws when no grant is stored and the client is not interactive', async () => {
    const { client } = create({ interactive: false })

    const error = (await client.token().catch((error: Error) => error)) as Error

    // The port changes on every run, so the issuer is replaced.
    expect(error.name).toMatchInlineSnapshot(`"Client.AuthorizationRequiredError"`)
    expect(error.message.replace(server.url, '<issuer>')).toMatchInlineSnapshot(
      `
      "Authorization is required for <issuer>.

      To resolve:
      1. On a device, run \`authorize\` (\`handshakes authorize\` in the CLI) to run the device grant.
      2. In CI, check that the platform is detected with \`handshakes status\`."
    `,
    )
  })

  test('deletes a grant whose refresh token the server rejects', async () => {
    const store = Store.memory()
    const key = Grant.key({ clientId: server.clientId, issuer: server.url })
    const grant = await create({ store }).client.authorize()
    await store.set(key, { ...grant, expiresAt: Date.now(), refreshToken: 'unknown' })
    const { client } = create({ interactive: false, store })

    await expect(client.token()).rejects.toThrow(Client.AuthorizationRequiredError)
    expect(await store.get(key)).toMatchInlineSnapshot(`undefined`)
  })

  test('shares one request between concurrent calls', async () => {
    const { approvals, client } = create()

    const [first, second] = await Promise.all([client.token(), client.token()])

    expect(first.value).toBe(second.value)
    expect(approvals.length).toMatchInlineSnapshot(`1`)
  })
})

describe('fetch', () => {
  test('sends the access token as a bearer token', async () => {
    const { client } = create()

    const response = await client.fetch(`${server.url}/oauth2/userinfo`)

    expect(response.status).toMatchInlineSnapshot(`200`)
    expect(((await response.json()) as { email: string }).email).toMatchInlineSnapshot(
      `"test@example.com"`,
    )
  })
  test('throws before it sends a token outside the resource', async () => {
    const { client } = create({ resource: `${server.url}/oauth2`, store: Store.memory() })

    const error = await client.fetch('https://other.example.com/oauth2/userinfo').then(
      () => undefined,
      (error: Client.ResourceError) => error,
    )

    expect(error?.name).toMatchInlineSnapshot(`"Client.ResourceError"`)
    expect(error?.steps).toMatchInlineSnapshot(`
      [
        "Send the request to a URL at or below the resource, which the access token is for.",
        "For another API, create a client with that API as its \`resource\`.",
      ]
    `)
  })

  test('reads no stored grant of another resource', async () => {
    const store = Store.memory()
    await create({ store }).client.authorize()
    const { client } = create({ interactive: false, resource: 'https://other.example.com', store })

    await expect(client.token()).rejects.toThrow(Client.AuthorizationRequiredError)
  })
})

describe('revoke', () => {
  test('revokes the refresh token and deletes the grant', async () => {
    const store = Store.memory()
    const key = Grant.key({ clientId: server.clientId, issuer: server.url })
    const { client } = create({ store })
    const grant = await client.authorize()

    await client.revoke()

    expect(await store.get(key)).toMatchInlineSnapshot(`undefined`)
    expect(await userinfo(grant.accessToken)).toMatchInlineSnapshot(`401`)
  })
})

describe('status', () => {
  test('describes the stored grant without token values', async () => {
    const { client } = create()
    await client.authorize()

    expect(await client.status()).toMatchInlineSnapshot(
      { expiresAt: expect.any(Number) },
      `
      {
        "expiresAt": Any<Number>,
        "method": "grant",
        "refreshable": true,
      }
    `,
    )
  })

  test('describes a client without a grant', async () => {
    const { client } = create({ interactive: false })

    expect(await client.status()).toMatchInlineSnapshot(`
      {
        "checked": [
          "vercel",
          "githubActions",
          "gitlab",
          "circleci",
          "azure",
          "gcp",
        ],
        "interactive": false,
        "method": "none",
      }
    `)
  })

  test('reports the interactive default that token applies', async () => {
    // `CI` in the injected environment disables the device grant, also when stdin is a TTY.
    const { approvals, client } = create({ env: { CI: 'true' }, interactive: undefined })

    const status = await client.status()
    const error = await client.token().catch((error: unknown) => error)

    expect(status).toMatchInlineSnapshot(`
      {
        "checked": [
          "vercel",
          "githubActions",
          "gitlab",
          "circleci",
          "azure",
          "gcp",
        ],
        "interactive": false,
        "method": "none",
      }
    `)
    expect(error).toBeInstanceOf(Client.AuthorizationRequiredError)
    expect(approvals.length).toMatchInlineSnapshot(`0`)
  })
})

describe('with a subject token', () => {
  let exchanges: number
  let issuer: Issuer.Issuer
  let server: Awaited<ReturnType<typeof Http.serve>>

  beforeAll(async () => {
    exchanges = 0
    issuer = await Issuer.create()
    server = await Http.serve(
      (url) =>
        ExchangeServer.create({
          issue: async (context) => {
            exchanges += 1
            return { accessToken: `key_${exchanges}`, expiresAt: context.expiresAt }
          },
          issuer: url,
          policies: [
            Policy.githubActions({
              audience: url,
              issuer: issuer.url,
              repositoryId: '812345',
              scopes: ['data:read'],
            }),
            Policy.wag({
              audience: url,
              issuer: issuer.url,
              resources: ['https://api.example.com'],
              scopes: ['tickets:read'],
            }),
          ],
        }).fetch,
    )
  })

  afterAll(async () => {
    await Promise.all([issuer.close(), server.close()])
  })

  test('sends a Workload Authorization Grant with the JWT bearer grant', async () => {
    const client = Client.create({
      env: {},
      issuer: server.url,
      resource: 'https://api.example.com',
      sources: [
        Source.from({
          detect: () => true,
          name: 'agents',
          token: (context) => issuer.sign({ audience: context.audience, preset: 'wag' }),
        }),
      ],
    })

    const token = await client.token()

    // Only the `wag` policy grants `tickets:read`.
    expect(token.method).toMatchInlineSnapshot(`"exchange"`)
    expect(token.scope).toMatchInlineSnapshot(`"tickets:read"`)
    expect(token.expiresAt <= Date.now() + 300_000).toMatchInlineSnapshot(`true`)
  })

  test('exchanges the subject token of the detected source', async () => {
    const client = Client.create({
      env: await issuer.env({ preset: 'githubActions' }),
      issuer: server.url,
    })

    const token = await client.token()

    expect(token.method).toMatchInlineSnapshot(`"exchange"`)
    expect(token.scope).toMatchInlineSnapshot(`"data:read"`)
    expect(token.expiresAt <= Date.now() + 900_000).toMatchInlineSnapshot(`true`)
  })

  test('returns the cached access token until it expires', async () => {
    const client = Client.create({
      env: await issuer.env({ preset: 'githubActions' }),
      issuer: server.url,
    })
    const first = await client.token()

    const second = await client.token()

    expect(second.value).toBe(first.value)
  })

  test('describes the exchange without token values', async () => {
    const client = Client.create({
      env: await issuer.env({ preset: 'githubActions' }),
      issuer: server.url,
    })
    await client.token()

    const status = await client.status()

    expect(status).toMatchInlineSnapshot(
      { expiresAt: expect.any(Number) },
      `
      {
        "expiresAt": Any<Number>,
        "method": "exchange",
        "source": "githubActions",
      }
    `,
    )
  })

  test('throws when the server refuses the subject token', async () => {
    const client = Client.create({
      env: await issuer.env({ preset: 'githubActions' }),
      issuer: server.url,
      subjectAudience: 'https://other.example.com',
    })

    await expect(client.token()).rejects.toThrowErrorMatchingInlineSnapshot(
      `
      [Exchange.RejectedError: The server rejected the token exchange: invalid_grant (The subject token matches no trust policy.).

      To resolve:
      1. Check that a trust policy on the server matches the issuer, audience, and claims of the subject token.
      2. Check that the subject token has not expired.]
    `,
    )
  })
})

describe('discover', () => {
  let api: Awaited<ReturnType<typeof Http.serve>>

  beforeAll(async () => {
    api = await Http.serve((url) => {
      const items = Resource.create({
        authorizationServers: [server.url],
        resource: `${url}/items`,
      })
      const admin = Resource.create({
        authorizationServers: [server.url],
        resource: `${url}/admin`,
      })
      return async (request) => {
        const path = new URL(request.url).pathname
        if (request.url === items.metadataUrl) return items.metadata()
        if (request.url === admin.metadataUrl) return admin.metadata()
        // `/other` names the metadata of `/admin`, so a client must not send it a token for `/admin`.
        if (path.startsWith('/other')) return admin.challenge({ status: 'invalid' })
        return items.challenge({ status: 'invalid' })
      }
    })
  })

  afterAll(async () => {
    await api.close()
  })

  test('creates a client for the authorization server of the resource', async () => {
    const client = await Client.discover({ env: {}, resource: `${api.url}/items` })

    const error = await client.token().catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Client.AuthorizationRequiredError)
    expect(
      (error as Client.AuthorizationRequiredError).issuer === server.url,
    ).toMatchInlineSnapshot(`true`)
  })

  test('reads the metadata that the challenge of a URL names', async () => {
    const client = await Client.discover({ env: {}, url: `${api.url}/items/1` })

    expect((await client.status()).method).toMatchInlineSnapshot(`"none"`)
  })

  test('throws when the challenge names the metadata of another resource', async () => {
    await expect(Client.discover({ env: {}, url: `${api.url}/other/1` })).rejects.toThrow(
      Client.DiscoveryError,
    )
  })
})
