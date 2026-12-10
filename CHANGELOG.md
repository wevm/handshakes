# handshakes

## 0.1.0

### Minor Changes

- 6443ef4: Added Workload Authorization Grant support (draft-carleton-workload-authz-grant): `Policy.wag`, the JWT bearer grant on `Server.create`, `Exchange.assertion`, and the `wag` preset of `Issuer.create`. `Client` sends a subject token with `typ: oauth-wag+jwt` as a grant.
