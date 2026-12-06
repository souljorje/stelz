import { useState } from 'react';

import type { UiProfile, UiScriptsUpdate } from '#src/api/contracts.ts';

import { errorMessage } from './api.ts';
import { Notice } from './components';

const grants = {
  scripts: {
    key: 'allowScripts',
    title: 'Scripts',
    label: 'Allow scripts',
    help: 'Lets an agent run JavaScript with tab_evaluate and tab_init_script. A registered tab_init_script stays until its tab closes.',
  },
  files: {
    key: 'allowFiles',
    title: 'Files',
    label: 'Allow files',
    help: 'Allows uploads and downloads in this profile’s files/ folder. Stelz captures downloads while this setting is on. Turning it off keeps saved files.',
  },
  handoff: {
    key: 'humanHandoff',
    title: 'Human handoff',
    label: 'Human handoff',
    help: 'When on, the agent asks you to sign in. Human verification always requires your help.',
  },
} as const;

export function ProfileGrantForm({
  grant,
  profile,
  connected,
  busy,
  onSave,
}: {
  grant: keyof typeof grants;
  profile: UiProfile;
  connected: boolean;
  busy: boolean;
  onSave: (id: string, update: UiScriptsUpdate) => Promise<UiProfile>;
}) {
  const [selection, setSelection] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const { key, title, label, help } = grants[grant];
  const setting = title.toLowerCase();
  const selected = selection ?? profile[key];
  const pending = busy || !!profile.pendingAction;
  const id = `${grant}-${profile.id}`;
  const change = async (next: boolean) => {
    if (next === profile[key] || !connected || pending || selection !== null) {
      return;
    }
    setSelection(next);
    setError('');
    setSaved(false);
    try {
      await onSave(profile.id, { allow: next });
      setSaved(true);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSelection(null);
    }
  };
  return (
    <section
      className="detail-section scripts-section"
      aria-labelledby={`${id}-heading`}
    >
      <h2 className="sr-only" id={`${id}-heading`}>
        {title}
      </h2>
      <div className="form-field">
        <label className="check-label" htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            checked={selected}
            disabled={!connected || pending || selection !== null}
            aria-describedby={`${id}-help ${id}-status`}
            onChange={(event) => void change(event.target.checked)}
          />
          {label}
        </label>
        <p className="field-help" id={`${id}-help`}>
          {help} Only you can change this setting.
        </p>
        <p className="field-help" id={`${id}-status`} role="status">
          {selection !== null
            ? `Saving ${setting} setting…`
            : !connected
              ? `Reconnect to change the ${setting} setting.`
              : pending
                ? 'Wait for the current service action to finish.'
                : saved
                  ? `${title} setting saved. Applies to the next call.`
                  : ''}
        </p>
      </div>
      {error && (
        <Notice kind="error" alert>
          {error}
        </Notice>
      )}
    </section>
  );
}
