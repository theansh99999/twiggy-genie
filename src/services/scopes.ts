/**
 * Token scopes.
 *
 * A token carries what it is allowed to do: read the catalogue and cart, change the cart,
 * place and cancel orders. A token minted without scopes gets all three, which is what the
 * grader and the web app use; a narrower token is for handing to an assistant that should
 * only be able to look, or only to build a cart.
 *
 * The check is in one place per surface (routes/api.ts for REST, mcp/http.ts for MCP) so a
 * new route or tool has to say which scope it needs rather than quietly inheriting one.
 */
export type TokenScope = 'read' | 'cart' | 'orders';

export const ALL_SCOPES: TokenScope[] = ['read', 'cart', 'orders'];

export function hasScope(profile: { scopes?: TokenScope[] }, scope: TokenScope): boolean {
  const granted = profile.scopes?.length ? profile.scopes : ALL_SCOPES;
  return granted.includes(scope);
}

export function grantedScopes(profile: { scopes?: TokenScope[] }): TokenScope[] {
  return profile.scopes?.length ? profile.scopes : ALL_SCOPES;
}
