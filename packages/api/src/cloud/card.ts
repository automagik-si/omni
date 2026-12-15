// Adapted from Workit's documents.html and layout.html for Omni's preview and agent handoff.
// Copyright 2026 Namastex Labs. Apache-2.0. See assets/NOTICE.
import { html } from 'hono/html';
import { type Discovery, guide, paths, repository } from './discovery';

const clients = [
  { id: 'claude', name: 'Claude Code', example: (url: string) => `claude mcp add --transport http omni ${url}` },
  { id: 'codex', name: 'Codex', example: (url: string) => `codex mcp add omni --url ${url}` },
  { id: 'cursor', name: 'Cursor', example: (url: string) => JSON.stringify({ mcpServers: { omni: { url } } }) },
  { id: 'alex', name: 'Alex', example: (url: string) => `alex-mcp pair omni --url ${url} --transport streamable-http` },
];

const prerequisites = html`<section class="connect" aria-labelledby="requirements">
  <h2 id="requirements" class="connect-label">What you’ll need</h2>
  <ul class="requirements">
    <li>An Automagik ID and an Omni you control</li>
    <li>A compatible local connector for your workspace or agent</li>
    <li>A direct network path between your workspace and your Omni</li>
  </ul>
  <p class="connect-hint">Pairing is unavailable in this preview.</p>
</section>`;

function clientTabs(endpoint: string) {
  return html`<section class="connect" aria-labelledby="connect-heading">
    <h2 id="connect-heading" class="connect-label">MCP configuration examples</h2>
    <div class="connect-bar" role="tablist" aria-label="Agent client">
      ${clients.map(
        ({ id, name }, i) => html`
        <button type="button" role="tab" class="connect-tab" id="tab-${id}" aria-controls="panel-${id}"
          aria-selected="${String(i === 0)}" tabindex="${i ? -1 : 0}">${name}</button>`,
      )}
    </div>
    ${clients.map(
      ({ id, name, example }, i) => html`
      <div role="tabpanel" id="panel-${id}" aria-labelledby="tab-${id}" tabindex="0" ${i ? 'hidden' : ''}>
        ${id === 'alex' ? html`<p class="connect-hint">Transport example only. OAuth support is unverified.</p>` : ''}
        <div class="snippet">
        <pre class="connect-code"><code>${example(endpoint)}</code></pre>
        <button type="button" class="copy" aria-label="Copy ${name} example" hidden>Copy</button>
        </div>
      </div>`,
    )}
    <p class="connect-hint" role="status"></p>
    <p class="connect-hint">Client support is unverified. Pairing requires a compatible local connector.</p>
  </section>`;
}

export function renderCard(base: string, metadata?: Discovery) {
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Omni Cloud · Connection preview</title>
  <meta name="description" content="Explore how to connect your Omni to a workspace or agent with your approval.">
  <link rel="canonical" href="${base}/">
  <link rel="stylesheet" href="/assets/card.css">
  ${metadata ? html`<script defer src="/assets/tabs.js"></script>` : ''}
</head>
<body>
  <div class="stage" aria-hidden="true">
    <svg class="sky sky-left" viewBox="0 0 360 520" focusable="false">
      <path class="sky-line" d="M34 96 150 212 60 318M150 212l150 60"/>
      <path class="sky-arc" d="M96 36c92 60 132 150 118 262"/>
      <circle class="node node-cyan" cx="34" cy="96" r="7"/>
      <circle class="node node-lilac" cx="150" cy="212" r="15"/>
      <circle class="node node-pink" cx="60" cy="318" r="8"/>
      <circle class="node node-cyan" cx="300" cy="272" r="6"/>
    </svg>
    <svg class="sky sky-right" viewBox="0 0 360 520" focusable="false">
      <path class="sky-line" d="M326 120 214 196l72 132M214 196 70 150"/>
      <path class="sky-arc" d="M300 470C190 430 120 350 110 250"/>
      <circle class="node node-pink" cx="326" cy="120" r="9"/>
      <circle class="node node-cyan" cx="214" cy="196" r="13"/>
      <circle class="node node-lilac" cx="286" cy="328" r="8"/>
      <circle class="node node-pink" cx="70" cy="150" r="5"/>
    </svg>
  </div>
  <div class="shell">
    <div class="column doc">
      <header class="brand">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="/assets/automagik-lockup-three-colours-cream-header.svg">
          <img src="/assets/automagik-lockup-three-colours-ink-header.svg" width="1632" height="264" alt="Automagik">
        </picture>
      </header>
      <main class="middle">
        <article class="card hero" aria-labelledby="page-title">
          <header class="hero-header">
            <p class="hero-eyebrow">Omni &middot; Open source &middot; Preview</p>
            <h1 id="page-title"><span class="product">Omni Cloud</span> Connect your Omni to a workspace or agent.</h1>
            <p class="hero-lead">${metadata ? 'Cloud helps set up the connection.' : 'In v1, Cloud would help set up the connection.'} Messages are designed to travel directly between your workspace and your Omni. That’s where you’d approve your agent’s request or disconnect it.</p>
            <ul class="hero-badges" aria-label="Planned connection model">
              <li>Your Omni</li><li>One workspace</li><li>Direct connection</li>
            </ul>
          </header>
          <nav class="hero-actions" aria-label="Learn about Omni">
            <a class="button primary" href="${guide}">Read the connection guide</a>
            <a class="button secondary" href="${repository}">GitHub</a>
          </nav>
          ${metadata ? clientTabs(metadata.resource.resource) : prerequisites}
          <footer class="hero-footer">
            <nav class="hero-agents" aria-label="For agents">
              <span class="hero-agents-label">For LLMs &amp; agents</span>
              <span><a href="${base + paths.llms}">llms.txt</a>
                ${
                  metadata
                    ? html` &middot; <a href="${base + paths.card}">MCP Card</a>
                  &middot; <a href="${metadata.card.authentication.resource_metadata}">OAuth Metadata</a>
                  &middot; <code>${metadata.resource.resource}</code>`
                    : ' · Preview notes'
                }</span>
            </nav>
          </footer>
        </article>
      </main>
    </div>
  </div>
</body>
</html>`;
}
