/** @module Exchanges subject tokens of the local issuer at the token endpoint, and checks every refusal. */
import { Policy, Server } from 'handshakes/server'
import { Issuer } from 'handshakes/test'
import * as Http from '../../test/Http.js'

describe('create', () => {
  let issued: Server.IssueContext[]
  let issuer: Issuer.Issuer
  let other: Issuer.Issuer
  let server: Awaited<ReturnType<typeof Http.serve>>

  beforeAll(async () => {
    issued = []
    issuer = await Issuer.create()
    other = await Issuer.create()
    server = await Http.serve(
      (url) =>
        Server.create({
          issue: async (context) => {
            issued.push(context)
            return { accessToken: `key_${issued.length}`, expiresAt: context.expiresAt }
          },
          issuer: url,
          policies: [
            Policy.githubActions({
              audience: url,
              issuer: issuer.url,
              ref: 'refs/heads/main',
              repositoryId: '812345',
              scopes: ['data:read', 'data:write'],
            }),
          ],
        }).fetch,
    )
  })

  afterAll(async () => {
    await Promise.all([issuer.close(), other.close(), server.close()])
  })

  /** Sends a token exchange request with `fields`, and returns the status and the JSON body. */
  async function exchange(fields: Record<string, string>) {
    const response = await fetch(`${server.url}/oauth2/token`, {
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        ...fields,
      }),
      method: 'POST',
    })
    return { body: (await response.json()) as Record<string, unknown>, status: response.status }
  }

  test('serves authorization server metadata', async () => {
    const metadata = (await (
      await fetch(`${server.url}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>

    expect(metadata['issuer'] === server.url).toMatchInlineSnapshot(`true`)
    expect(String(metadata['token_endpoint']).replace(server.url, '')).toMatchInlineSnapshot(
      `"/oauth2/token"`,
    )
    expect(metadata['grant_types_supported']).toMatchInlineSnapshot(`
      [
        "urn:ietf:params:oauth:grant-type:token-exchange",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ]
    `)
  })

  test('exchanges a subject token that matches a policy', async () => {
    const subjectToken = await issuer.sign({ audience: server.url, preset: 'githubActions' })

    const result = await exchange({ subject_token: subjectToken })

    expect(result.status).toMatchInlineSnapshot(`200`)
    expect(result.body).toMatchInlineSnapshot(
      {
        access_token: expect.any(String),
        expires_in: expect.any(Number),
      },
      `
      {
        "access_token": Any<String>,
        "expires_in": Any<Number>,
        "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
        "scope": "data:read data:write",
        "token_type": "Bearer",
      }
    `,
    )
    expect(issued.at(-1)?.claims['repository_id']).toMatchInlineSnapshot(`"812345"`)
  })

  test('caps the lifetime at the expiry of the subject token', async () => {
    const subjectToken = await issuer.sign({
      audience: server.url,
      expiresIn: 120,
      preset: 'githubActions',
    })

    const result = await exchange({ subject_token: subjectToken })

    expect((result.body['expires_in'] as number) <= 120).toMatchInlineSnapshot(`true`)
  })

  test('issues a requested subset of the scopes', async () => {
    const subjectToken = await issuer.sign({ audience: server.url, preset: 'githubActions' })

    const result = await exchange({ scope: 'data:read', subject_token: subjectToken })

    expect(result.body['scope']).toMatchInlineSnapshot(`"data:read"`)
  })

  test('rejects scopes beyond the policy', async () => {
    const subjectToken = await issuer.sign({ audience: server.url, preset: 'githubActions' })

    const result = await exchange({ scope: 'admin', subject_token: subjectToken })

    expect(result).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_scope",
          "error_description": "The requested scope exceeds the scopes of the trust policy.",
        },
        "status": 400,
      }
    `)
  })

  test.each([
    ['another repository', { claims: { repository_id: '999999' } }],
    ['another ref', { claims: { ref: 'refs/heads/dev' } }],
    ['another audience', { audience: 'https://other.example.com' }],
    ['an expired token', { expiresIn: -10 }],
  ] as const)('refuses %s', async (_, options) => {
    const subjectToken = await issuer.sign({
      audience: server.url,
      preset: 'githubActions',
      ...options,
    })

    const result = await exchange({ subject_token: subjectToken })

    expect(result).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_grant",
          "error_description": "The subject token matches no trust policy.",
        },
        "status": 400,
      }
    `)
  })

  test('refuses a token of an issuer that no policy names', async () => {
    const subjectToken = await other.sign({ audience: server.url, preset: 'githubActions' })

    const result = await exchange({ subject_token: subjectToken })

    expect(result.status).toMatchInlineSnapshot(`400`)
  })

  test('refuses a token signed by another key', async () => {
    const subjectToken = await other.sign({
      audience: server.url,
      claims: { iss: issuer.url },
      preset: 'githubActions',
    })

    const result = await exchange({ subject_token: subjectToken })

    expect(result.status).toMatchInlineSnapshot(`400`)
  })

  test('refuses an unsigned token', async () => {
    const signed = await issuer.sign({ audience: server.url, preset: 'githubActions' })
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')

    const result = await exchange({ subject_token: `${header}.${signed.split('.')[1]}.` })

    expect(result.status).toMatchInlineSnapshot(`400`)
  })

  test('rejects a resource that the policy does not list', async () => {
    const subjectToken = await issuer.sign({ audience: server.url, preset: 'githubActions' })

    const result = await exchange({
      resource: 'https://other.example.com',
      subject_token: subjectToken,
    })

    expect(result).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_target",
          "error_description": "The requested resource is not a resource of the trust policy. Request a resource that the policy lists.",
        },
        "status": 400,
      }
    `)
  })

  test('rejects a policy without claims', () => {
    expect(() =>
      Server.create({
        issue: async () => ({ accessToken: 'unused', expiresAt: 0 }),
        issuer: 'https://auth.example.com',
        policies: [
          Policy.from({
            audience: 'https://auth.example.com',
            claims: {},
            id: 'any',
            issuer: 'https://token.actions.githubusercontent.com',
            scopes: [],
          }),
        ],
      }),
    ).toThrowErrorMatchingInlineSnapshot(
      `[TypeError: The policy any has no claims, so it matches every token of https://token.actions.githubusercontent.com. Add a claim that names the workload, such as \`repository_id\`.]`,
    )
  })

  test('rejects a body larger than 64 KiB', async () => {
    const result = await exchange({ subject_token: 'x'.repeat(70_000) })

    expect(result.body['error_description']).toMatchInlineSnapshot(
      `"The request body exceeds 65536 bytes. Send only the token exchange fields."`,
    )
  })

  test('rejects another grant type', async () => {
    const result = await exchange({ grant_type: 'client_credentials' })

    expect(result).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "unsupported_grant_type",
          "error_description": "grant_type must be urn:ietf:params:oauth:grant-type:token-exchange or urn:ietf:params:oauth:grant-type:jwt-bearer.",
        },
        "status": 400,
      }
    `)
  })

  test('rejects a request without a subject token', async () => {
    const result = await exchange({})

    expect(result).toMatchInlineSnapshot(`
      {
        "body": {
          "error": "invalid_request",
          "error_description": "subject_token is required.",
        },
        "status": 400,
      }
    `)
  })
  describe('Workload Authorization Grant', () => {
    let wag: Awaited<ReturnType<typeof Http.serve>>

    beforeAll(async () => {
      wag = await Http.serve(
        (url) =>
          Server.create({
            issue: async (context) => {
              issued.push(context)
              return { accessToken: `key_${issued.length}`, expiresAt: context.expiresAt }
            },
            issuer: url,
            policies: [
              Policy.wag({
                audience: url,
                issuer: issuer.url,
                resources: ['https://api.example.com'],
                scopes: ['tickets:read', 'comments:write'],
              }),
              Policy.wag({
                audience: url,
                claims: { roles: 'databases-team', tenant: 'acme' },
                issuer: other.url,
                scopes: ['logs:read'],
              }),
            ],
          }).fetch,
      )
    })

    afterAll(async () => {
      await wag.close()
    })

    /** Sends a JWT bearer grant request with `fields`, and returns the status and the JSON body. */
    async function grant(fields: Record<string, string>) {
      const response = await fetch(`${wag.url}/oauth2/token`, {
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          ...fields,
        }),
        method: 'POST',
      })
      return { body: (await response.json()) as Record<string, unknown>, status: response.status }
    }

    test('advertises the grant profile', async () => {
      const metadata = (await (
        await fetch(`${wag.url}/.well-known/oauth-authorization-server`)
      ).json()) as Record<string, unknown>

      expect(metadata['authorization_grant_profiles_supported']).toMatchInlineSnapshot(`
        [
          "urn:ietf:params:oauth:grant-profile:wag",
        ]
      `)
      expect(metadata['grant_types_supported']).toMatchInlineSnapshot(`
        [
          "urn:ietf:params:oauth:grant-type:token-exchange",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ]
      `)
    })

    test('issues a token for a workload that the server has not received before', async () => {
      const assertion = await issuer.sign({
        audience: wag.url,
        claims: { sub: `agent/${crypto.randomUUID()}` },
        preset: 'wag',
      })

      const result = await grant({ assertion, resource: 'https://api.example.com' })

      expect(result.status).toMatchInlineSnapshot(`200`)
      expect(result.body).toMatchInlineSnapshot(
        { access_token: expect.any(String), expires_in: expect.any(Number) },
        `
        {
          "access_token": Any<String>,
          "expires_in": Any<Number>,
          "scope": "tickets:read comments:write",
          "token_type": "Bearer",
        }
      `,
      )
      expect(issued.at(-1)?.policy.id === `wag:${issuer.url}`).toMatchInlineSnapshot(`true`)
      expect(issued.at(-1)?.resources).toMatchInlineSnapshot(`
        [
          "https://api.example.com",
        ]
      `)
    })

    test('matches one value of a list claim', async () => {
      const assertion = await other.sign({
        audience: wag.url,
        claims: { tenant: 'acme' },
        preset: 'wag',
      })

      const result = await grant({ assertion })

      expect(result.body['scope']).toMatchInlineSnapshot(`"logs:read"`)
    })

    test.each([
      ['another tenant', { claims: { tenant: 'globex' } }],
      ['another role', { claims: { roles: ['payments-team'], tenant: 'acme' } }],
    ] as const)('refuses %s', async (_, options) => {
      const assertion = await other.sign({ audience: wag.url, preset: 'wag', ...options })

      const result = await grant({ assertion })

      expect(result.status).toMatchInlineSnapshot(`400`)
    })

    test.each([
      ['an audience other than the issuer', () => ({ audience: 'https://other.example.com' })],
      ['several audiences', () => ({ claims: { aud: [wag.url, 'https://other.example.com'] } })],
      ['a grant without jti', () => ({ claims: { jti: undefined } })],
      ['a grant without sub', () => ({ claims: { sub: undefined } })],
      ['an expired grant', () => ({ expiresIn: -10 })],
    ] as const)('refuses %s', async (_, options) => {
      const assertion = await issuer.sign({ audience: wag.url, preset: 'wag', ...options() })

      const result = await grant({ assertion })

      expect(result).toMatchInlineSnapshot(`
        {
          "body": {
            "error": "invalid_grant",
            "error_description": "The assertion matches no trust policy. The platform must issue a valid assertion, or an administrator of the authorization server must trust its issuer.",
          },
          "status": 400,
        }
      `)
    })

    test('refuses a subject token of a platform as a grant', async () => {
      const assertion = await issuer.sign({ audience: wag.url, preset: 'githubActions' })

      const result = await grant({ assertion })

      expect(result.status).toMatchInlineSnapshot(`400`)
    })

    test('refuses a grant as the subject token of a token exchange', async () => {
      // The claims match the GitHub Actions policy of `server`. Only the `typ` of the grant differs.
      const subjectToken = await issuer.sign({
        audience: server.url,
        claims: { ref: 'refs/heads/main', repository_id: '812345' },
        preset: 'wag',
      })

      const result = await exchange({ subject_token: subjectToken })

      expect(result).toMatchInlineSnapshot(`
        {
          "body": {
            "error": "invalid_grant",
            "error_description": "The subject token matches no trust policy.",
          },
          "status": 400,
        }
      `)
    })

    test('refuses a grant that a policy of the token exchange names', async () => {
      const assertion = await issuer.sign({
        audience: server.url,
        claims: { repository_id: '812345' },
        preset: 'wag',
      })

      const result = await (
        await fetch(`${server.url}/oauth2/token`, {
          body: new URLSearchParams({
            assertion,
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          }),
          method: 'POST',
        })
      ).json()

      expect(result).toMatchInlineSnapshot(`
        {
          "error": "invalid_grant",
          "error_description": "The assertion matches no trust policy. The platform must issue a valid assertion, or an administrator of the authorization server must trust its issuer.",
        }
      `)
    })

    test('rejects a request without an assertion', async () => {
      const result = await grant({})

      expect(result).toMatchInlineSnapshot(`
        {
          "body": {
            "error": "invalid_request",
            "error_description": "assertion is required.",
          },
          "status": 400,
        }
      `)
    })

    test('rejects a policy that matches nickname', () => {
      expect(() =>
        Server.create({
          issue: async () => ({ accessToken: 'unused', expiresAt: 0 }),
          issuer: 'https://auth.example.com',
          policies: [
            Policy.wag({
              audience: 'https://auth.example.com',
              claims: { nickname: 'Database Migration helper' },
              issuer: 'https://agents.example.com',
              scopes: [],
            }),
          ],
        }),
      ).toThrowErrorMatchingInlineSnapshot(
        `[TypeError: The policy wag:https://agents.example.com matches \`nickname\`, which the platform sets freely. Match a claim that names the workload, such as \`sub\` or \`roles\`.]`,
      )
    })
  })
})
