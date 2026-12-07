import { describe, expect, test } from 'bun:test';

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { UI_ACTIONS } from '#src/api/contracts.ts';
import type {
  UiNetwork,
  UiPhase,
  UiProfile,
  UiSnapshot,
} from '#src/api/contracts.ts';
import {
  actionReason,
  boundedLog,
  hasProxy,
  homeCommand,
  mcpCommand,
  networkDirty,
  networkDraft,
  networkUpdate,
  proxyDisplay,
  redact,
  shellQuote,
} from '#ui/src/model.ts';
import { ProfileDetail } from '#ui/src/ProfileDetail.tsx';
import { ProxyField } from '#ui/src/ProxyField.tsx';
import { ProfileGrantForm } from '#ui/src/ScriptsForm.tsx';
import { TypingForm } from '#ui/src/TypingForm.tsx';

const network: UiNetwork = {
  revision: 'revision-1',
  proxyEnv: null,
  expectedIPEnv: null,
  proxyDisplay: null,
  proxyConfigured: false,
  expectedIp: '203.0.113.1',
  proxyReadOnly: false,
  expectedIpReadOnly: false,
};
function profile(phase: UiPhase, changes: Partial<UiProfile> = {}): UiProfile {
  return {
    id: 'profile-01',
    name: 'profile-01',
    phase,
    port: 9340,
    storage: 'native',
    typingMode: 'balanced',
    typing: {
      revision: 'typing-revision-1',
      mode: null,
      defaultMode: 'balanced',
    },
    allowScripts: false,
    allowFiles: false,
    humanHandoff: false,
    restartToUpdate: false,
    instanceId: null,
    exitIp: null,
    checkedAt: null,
    fixedIpVerified: false,
    windowControls: { available: false, reason: null },
    controller: null,
    supervisorPid: null,
    serverPid: null,
    ownership: null,
    fingerprintSha256: null,
    engineSha256: null,
    error: null,
    controlError: null,
    configurationError: null,
    network,
    ...changes,
  };
}
function context(row: UiProfile) {
  const snapshot: UiSnapshot = {
    home: '/tmp/stelz',
    version: '0.2.0',
    upstreamVersion: '1.18.1',
    initialized: true,
    setup: true,
    catalogRevision: 'a'.repeat(64),
    profiles: [row],
    updatedAt: new Date().toISOString(),
  };
  return { snapshot, connected: true, pending: false };
}

describe('lifecycle guards', () => {
  test('ready is independent of controller ownership', () => {
    const row = profile('ready');
    expect(actionReason(row, 'pause', context(row))).toBeNull();
    expect(actionReason(row, 'release', context(row))).toContain(
      'No controller',
    );
    const held = {
      ...row,
      controller: {
        label: 'MCP client',
        pid: 41,
        activeActions: 0,
        releasing: false,
      },
    };
    expect(actionReason(held, 'release', context(held))).toBeNull();
    expect(actionReason(held, 'resume', context(held))).not.toBeNull();
  });
  test('transitions and uncertain process ownership disable every mutation', () => {
    for (const phase of [
      'starting',
      'stopping',
      'ownership_unknown',
      'unclean',
    ] as const) {
      const row = profile(phase, {
        controller: {
          label: 'MCP client',
          pid: 42,
          activeActions: 0,
          releasing: false,
        },
      });
      for (const action of UI_ACTIONS) {
        expect(actionReason(row, action, context(row))).not.toBeNull();
      }
    }
  });
  test('configuration blocks start but other running profiles do not', () => {
    const row = profile('stopped', { configurationError: 'Proxy is missing' });
    expect(actionReason(row, 'start', context(row))).toContain('configuration');
    const clean = profile('stopped');
    const full = context(clean);
    full.snapshot.profiles.push(
      ...['ready', 'paused', 'orphaned', 'blocked'].map((phase, index) =>
        profile(phase as UiPhase, { id: `other-${index}` }),
      ),
    );
    expect(actionReason(clean, 'start', full)).toBeNull();
  });
  test('disconnected and pending states disable every mutation', () => {
    const row = profile('ready');
    for (const action of UI_ACTIONS) {
      expect(
        actionReason(row, action, { ...context(row), connected: false }),
      ).not.toBeNull();
      expect(
        actionReason(row, action, { ...context(row), pending: true }),
      ).not.toBeNull();
    }
  });
  test('recheck does not grant resume to verification_failed', () => {
    const row = profile('verification_failed');
    expect(actionReason(row, 'recheck', context(row))).toBeNull();
    expect(actionReason(row, 'resume', context(row))).not.toBeNull();
  });
  test('direct connections need no IP check unless an expected IP is configured', () => {
    const row = profile('ready', { network: { ...network, expectedIp: '' } });
    expect(actionReason(row, 'recheck', context(row))).toContain('not enabled');
    expect(actionReason(row, 'pause', context(row))).toBeNull();
  });
});

describe('network updates', () => {
  const proxied: UiNetwork = {
    ...network,
    proxyEnv: 'PROXY_URL',
    proxyDisplay: 'http://proxy.example:8080',
    proxyConfigured: true,
  };
  test('provider previews hide credentials and expose the assumed protocol', () => {
    const html = renderToStaticMarkup(
      createElement(ProxyField, {
        value: 'proxy.test:8080:private-user:private-password',
        disabled: false,
        onChange: () => {
          throw Error('Rendering must not change a proxy.');
        },
        onValidityChange: () => {},
      }),
    );
    expect(html).toContain('value="http://proxy.test:8080"');
    expect(html).toContain('HTTP assumed');
    expect(html).toContain('Credentials hidden');
    expect(html).not.toContain('private-user');
    expect(html).not.toContain('private-password');
    expect(html).not.toContain('fieldset');
  });
  test('network drafts preserve literal password spaces for shared normalization', () => {
    const baseline = networkDraft(network),
      proxyUrl = 'proxy.test:8080:user: password ';
    expect(
      networkUpdate({ ...baseline, proxyUrl }, baseline, network).proxyUrl,
    ).toBe(proxyUrl);
  });
  test('the saved address is visible, and an IP-only change preserves saved authentication', () => {
    const baseline = networkDraft(proxied);
    expect(baseline.proxyUrl).toBe('http://proxy.example:8080');
    expect(networkDirty(baseline, baseline)).toBe(false);
    expect(
      networkUpdate({ ...baseline, expectedIp: '' }, baseline, proxied),
    ).toEqual({ revision: 'revision-1', expectedIp: '' });
  });
  test('clearing a saved proxy explicitly removes it, and discard restores its address', () => {
    const baseline = networkDraft(proxied),
      cleared = { ...baseline, proxyUrl: '' };
    expect(networkDirty(cleared, baseline)).toBe(true);
    expect(networkUpdate(cleared, baseline, proxied)).toEqual({
      revision: 'revision-1',
      proxyUrl: null,
    });
    expect(networkDraft(proxied).proxyUrl).toBe(baseline.proxyUrl);
  });
  test("a newer observation cannot advance a dirty draft's revision", () => {
    const baseline = networkDraft(network);
    const update = networkUpdate(
      { ...baseline, proxyUrl: 'http://user:secret@proxy.example:80' },
      baseline,
      { ...network, revision: 'revision-2' },
    );
    expect(update.revision).toBe('revision-1');
    expect(update.proxyUrl).toBe('http://user:secret@proxy.example:80');
  });
  test('read-only references never receive override values', () => {
    const baseline = networkDraft(network);
    expect(
      networkUpdate(
        {
          ...baseline,
          proxyUrl: 'http://new:secret@proxy.example',
          expectedIp: '',
        },
        baseline,
        { ...network, proxyReadOnly: true, expectedIpReadOnly: true },
      ),
    ).toEqual({ revision: 'revision-1' });
  });
  test('a managed proxy can be unlinked without replacing its shared credential', () => {
    const managed = { ...proxied, proxyReadOnly: true },
      baseline = networkDraft(managed);
    expect(
      networkUpdate({ ...baseline, proxyUrl: '' }, baseline, managed),
    ).toEqual({ revision: 'revision-1', proxyUrl: null });
  });
  test('a missing configured proxy remains visible and can be explicitly removed', () => {
    const missing = {
      ...network,
      proxyEnv: 'MISSING_PROXY',
      proxyDisplay: 'Proxy unavailable',
    };
    const baseline = networkDraft(missing);
    expect(hasProxy(missing)).toBe(true);
    expect(
      networkUpdate({ ...baseline, expectedIp: '' }, baseline, missing),
    ).toEqual({ revision: 'revision-1', expectedIp: '' });
    expect(
      networkUpdate({ ...baseline, proxyUrl: '' }, baseline, missing),
    ).toEqual({ revision: 'revision-1', proxyUrl: null });
  });
});

describe('typing preferences', () => {
  const render = (row: UiProfile, connected = true, busy = false) =>
    renderToStaticMarkup(
      createElement(TypingForm, {
        profile: row,
        connected,
        busy,
        onSave: async () => {
          throw Error('Rendering must not save preferences.');
        },
      }),
    );
  test('the three typing choices show the effective inherited or explicit mode', () => {
    const row = profile('ready');
    expect(render(row)).toContain('value="balanced" selected=""');
    expect(render(row).match(/<option /g)).toHaveLength(3);
    expect(render(row)).not.toContain('Service default');
    expect(render(row)).not.toContain('value="inherit"');
    const inheritedInstant = {
      ...row,
      typingMode: 'instant' as const,
      typing: { ...row.typing, defaultMode: 'instant' as const },
    };
    expect(render(inheritedInstant)).toContain('value="instant" selected=""');
    expect(render(inheritedInstant)).toContain(
      'Enter the complete text at once.',
    );
    expect(
      render({
        ...inheritedInstant,
        typingMode: 'balanced',
        typing: { ...inheritedInstant.typing, mode: 'balanced' },
      }),
    ).toContain('value="balanced" selected=""');
  });
  test("offline, local pending, and another tab's pending operation disable typing", () => {
    const row = profile('ready');
    expect(render(row)).not.toMatch(/<select[^>]*disabled/);
    for (const html of [
      render(row, false),
      render(row, true, true),
      render({ ...row, pendingAction: 'stop' }),
      render({ ...row, pendingAction: 'typing' }),
    ]) {
      expect(html).toMatch(/<select[^>]*disabled/);
    }
    expect(render({ ...row, pendingAction: 'stop' })).toContain(
      'Wait for the current service action to finish.',
    );
  });
});

describe('scripts switch', () => {
  const render = (
    row: UiProfile,
    connected = true,
    busy = false,
    grant: 'scripts' | 'files' | 'handoff' = 'scripts',
  ) =>
    renderToStaticMarkup(
      createElement(ProfileGrantForm, {
        grant,
        profile: row,
        connected,
        busy,
        onSave: async () => {
          throw Error('Rendering must not save preferences.');
        },
      }),
    );
  test('the switch is off by default and shows what it allows', () => {
    const html = render(profile('ready'));
    expect(html).toContain('Allow scripts');
    expect(html).toMatch(/<input[^>]*type="checkbox"/);
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).toContain('tab_evaluate');
    expect(html).toContain('Only you can change this setting.');
    expect(html).toContain(
      'A registered tab_init_script stays until its tab closes.',
    );
    expect(render(profile('ready', { allowScripts: true }))).toMatch(
      /<input[^>]*checked/,
    );
  });
  test('the human handoff switch is off by default and explains the pause', () => {
    const html = render(profile('ready'), true, false, 'handoff');
    expect(html).toContain('Human handoff');
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).toContain('Human verification always requires your help.');
    expect(html).toContain('Only you can change this setting.');
    expect(
      render(profile('ready', { humanHandoff: true }), true, false, 'handoff'),
    ).toMatch(/<input[^>]*checked/);
  });
  test('offline, local pending, and another pending operation disable the switch', () => {
    const row = profile('ready');
    expect(render(row)).not.toMatch(/<input[^>]*disabled/);
    for (const html of [
      render(row, false),
      render(row, true, true),
      render({ ...row, pendingAction: 'stop' }),
      render({ ...row, pendingAction: 'scripts' }),
    ]) {
      expect(html).toMatch(/<input[^>]*disabled/);
    }
    expect(render({ ...row, pendingAction: 'stop' })).toContain(
      'Wait for the current service action to finish.',
    );
  });
});

describe('display boundaries', () => {
  test('proxy display exposes only the scheme and host', () => {
    expect(
      proxyDisplay(
        'http://user:password@proxy.example:8080/private?token=secret#secret',
      ),
    ).toBe('http://proxy.example:8080');
    expect(proxyDisplay('user:password@unparseable')).toBe('Configured proxy');
  });
  test('logs redact URL credentials, bearer headers, and named secrets', () => {
    const result = redact(
      'Proxy http://user:password@proxy.example\nAuthorization: Bearer private-token\nACCESS_KEY=private-key\napiToken=another-private-key',
    );
    for (const secret of [
      'user:password',
      'private-token',
      'private-key',
      'another-private-key',
    ]) {
      expect(result).not.toContain(secret);
    }
    expect(
      boundedLog(
        Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n'),
      ).split('\n'),
    ).toHaveLength(300);
    expect(boundedLog('a'.repeat(60_000)).length).toBeLessThanOrEqual(48_000);
  });
  test('shared MCP commands quote the service home and stay identical across profiles', () => {
    const home = "/tmp/operator's browser home";
    expect(homeCommand('doctor', home)).toBe(
      "STELZ_HOME='/tmp/operator'\"'\"'s browser home' stelz doctor",
    );
    expect(mcpCommand('profile-01', home)).toBe(homeCommand('mcp', home));
    expect(mcpCommand('profile-02', home)).toBe(mcpCommand('profile-01', home));
    expect(shellQuote("$(touch /tmp/never-executed) 'value'")).toBe(
      "'$(touch /tmp/never-executed) '\"'\"'value'\"'\"''",
    );
  });
  test('profile details show the shared command and a separate profile ID for tools', () => {
    for (const id of ['work', 'research']) {
      const row = profile('stopped', { id, name: 'Display name' }),
        ctx = context(row);
      const html = renderToStaticMarkup(
        createElement(ProfileDetail, {
          profile: row,
          snapshot: ctx.snapshot,
          context: ctx,
          mutationVersion: 0,
          onAction: () => {},
          onSave: async () => row,
          onTypingSave: async () => row,
          onScriptsSave: async () => row,
          onFilesSave: async () => row,
          onHandoffSave: async () => row,
          onBack: () => {},
          onDirtyChange: () => {},
          onDelete: () => {},
          onShow: async () => {},
          onExport: () => {},
        }),
      );
      expect(html).toContain('Copy shared MCP command');
      expect(html).toContain('stelz mcp');
      expect(html).not.toContain('--profile');
      expect(html).toContain('Profile ID for tools');
      expect(html).toContain(`>${id}</`);
      expect(html).toContain('controlHandle');
    }
  });
});
