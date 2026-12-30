export const paths = {
  protectedResource: '/.well-known/oauth-protected-resource/mcp',
  card: '/.well-known/mcp.json',
  llms: '/llms.txt',
};

export const repository = 'https://github.com/automagik-si/omni';
export const guide = `${repository}/blob/dev/docs/api/cloud.md`;

export type CloudIdentity = { publicUrl: string; issuer: string };

export function discovery({ publicUrl, issuer }: CloudIdentity) {
  const resource = {
    resource: `${publicUrl}/mcp`,
    authorization_servers: [issuer],
    scopes_supported: ['omni:attachments:read', 'omni:attachments:write'],
    bearer_methods_supported: ['header'],
  };
  const card = {
    name: 'Omni Cloud',
    description:
      'Request a direct connection to an Omni. A compatible local connector and owner approval are required.',
    url: resource.resource,
    transport: 'streamable-http',
    authentication: { type: 'oauth2', resource_metadata: publicUrl + paths.protectedResource },
    documentationUrl: guide,
  };
  return { resource, card };
}

export type Discovery = ReturnType<typeof discovery>;

export function llms(base: string, metadata?: Discovery) {
  const introduction = `# Omni Cloud

[Connection guide](${guide}) · [Home](${base}/)
`;
  if (!metadata)
    return `${introduction}
Preview only. Pairing and agent setup are unavailable.
`;
  const { resource, card } = metadata;
  return `${introduction}
${card.description} Client compatibility is unverified.

- [MCP server card](${base + paths.card})
- [OAuth protected resource metadata](${card.authentication.resource_metadata})
- Streamable HTTP endpoint and exact OAuth resource: ${resource.resource}
- Authorization server: ${resource.authorization_servers[0]}
- Request only the scopes needed from ${resource.scopes_supported.join(', ')}.

Use Automagik ID for consent. Never paste tokens into a conversation.
`;
}
