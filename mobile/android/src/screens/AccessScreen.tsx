// A session's Access screen (web: the Access panel; terminal: /access). What this session's
// sandbox can reach, its pending and active grants, the operator's settings for it, and the
// sandbox health in one line with Check again. Every change here is the operator's.

import React, { useCallback, useEffect, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import {
  accessApi, describeGrant, type SandboxDevice, grantsApi, remainingLabel, sandboxApi,
  type FolderMode, type SessionAccessSettings, type SessionAccessView,
} from '../api/sandbox';
import { useConnectionStore } from '../store/connection';
import { spacing } from '../theme/tokens';
import { Button, Field, PageHeader, Row, Rows, Segmented, SwitchRow, Text, TextField } from '../ui';

export function AccessScreen() {
  const navigation = useNavigation();
  const session = useConnectionStore(state => state.activeSessionName);
  const isConnected = useConnectionStore(state => state.isConnected);
  const [view, setView] = useState<SessionAccessView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [folders, setFolders] = useState('');
  const [env, setEnv] = useState('');
  const [minutes, setMinutes] = useState('');
  const [devices, setDevices] = useState<SandboxDevice[]>([]);

  const apply = useCallback((v: SessionAccessView) => {
    setView(v);
    setFolders(v.settings.ro_paths.join('\n'));
    setEnv(v.settings.env.join(', '));
    setMinutes(v.settings.grant_minutes ? String(v.settings.grant_minutes) : '');
  }, []);

  const load = useCallback(() => {
    if (!session || !isConnected) return;
    accessApi.get(session).then(apply).catch(e => setError(String(e?.message ?? e)));
    accessApi.devices().then(setDevices).catch(() => setDevices([]));
  }, [session, isConnected, apply]);

  useEffect(() => {
    load();
    const changed = accessApi.subscribe(name => { if (name === session) load(); });
    const health = sandboxApi.subscribe(() => load());
    const grants = grantsApi.subscribe(() => load());
    return () => { changed.close(); health.close(); grants.close(); };
  }, [load, session]);

  const save = async (patch: Partial<SessionAccessSettings>) => {
    if (!session) return;
    setBusy(true);
    try { apply(await accessApi.save(session, patch)); setError(null); }
    catch (e: any) { setError(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };

  const checkAgain = async () => {
    setBusy(true);
    try { await sandboxApi.run(); load(); } finally { setBusy(false); }
  };

  const decide = async (id: string, action: 'approve' | 'deny' | 'revoke', mode?: 'ro') => {
    if (action === 'approve') await grantsApi.approve(id, mode ? { mode } : {});
    else await grantsApi[action](id);
    load();
  };

  const back = { label: 'Chat', onPress: () => navigation.goBack() };
  if (!session) {
    return <View style={styles.page}><PageHeader title="Access" back={back} />
      <Text variant="body" tone="ink3" style={styles.pad}>Open a session to see its access.</Text></View>;
  }
  const s = view?.settings;
  const caps = view?.health.capabilities ?? {};
  const capHint = (key: string, ok: string) => {
    const c = caps[key];
    return !c || c.available ? ok : `Unavailable: ${c.reason ?? 'checking…'}`;
  };
  const pending = (view?.grants ?? []).filter(g => g.status === 'pending');
  const active = (view?.grants ?? []).filter(g => g.status === 'active');

  return (
    <View style={styles.page} testID="access-screen">
      <PageHeader title="Access" back={back} state={[{ text: s?.unconfined ? 'Unconfined' : 'Sandboxed', tone: s?.unconfined ? 'attention' : '' }, { text: session }]} />
      <ScrollView contentContainerStyle={styles.body}>
        {error ? <Text variant="caption" tone="danger" testID="access-error">{error}</Text> : null}

        <Section title="Health">
          <Text variant="body" testID="access-headline">{view?.health.headline ?? 'Checking…'}</Text>
          <Rows label="Problems">
            {(view?.health.problems ?? []).map(p => (
              <Row key={p.id} status="failed" title={p.title} testID={`access-problem-${p.id}`}
                sub={[p.detail, p.fix, p.command].filter(Boolean).join(' · ')} />
            ))}
          </Rows>
          <Button label="Check again" variant="secondary" disabled={busy} onPress={checkAgain} testID="access-check" />
        </Section>

        {s?.unconfined ? (
          <Section title="Shell runs unconfined" lede="No sandbox: this session's commands see the whole computer, as your user. File tools still stay in the attached folders." />
        ) : null}

        <Section title="Folders" lede="Attached folders this session can use.">
          <Rows empty="No folders attached.">
            {(view?.folders ?? []).map(f => (
              <View key={f} style={styles.folder} testID={`access-folder-${f}`}>
                <View style={{ flex: 1 }}>
                  <Text variant="body" style={{ fontWeight: '500' }}>{f.split('/').pop() || f}</Text>
                  <Text variant="caption" tone="ink3" numberOfLines={1}>{f}</Text>
                </View>
                <Segmented<FolderMode> accessibilityLabel={`Access to ${f}`} value={s?.folders?.[f] ?? 'rw'}
                  options={[{ value: 'rw', label: 'Edit' }, { value: 'ro', label: 'Read' }, { value: 'off', label: 'Off' }].map(o => ({ ...o, testID: `access-folder-${f}-${o.value}` })) as Array<{ value: FolderMode; label: string; testID: string }>}
                  onChange={m => save({ folders: { ...(s?.folders ?? {}), [f]: m } })} />
              </View>
            ))}
          </Rows>
        </Section>

        <Section title="Toolchains">
          <SwitchRow label="Toolchains" hint={(view?.toolchains ?? []).length ? `Read-only · ${(view?.toolchains ?? []).join(', ')}` : 'None found on this computer.'}
            value={s?.toolchains ?? true} disabled={busy || !s} onValueChange={v => save({ toolchains: v })} testID="access-toolchains" />
        </Section>

        <Section title="Shell and network">
          <SwitchRow label="Shell" hint={capHint('bash', 'Sandboxed bash')}
            value={s?.bash ?? true} disabled={busy || !s} onValueChange={v => save({ bash: v })} testID="access-bash" />
          <SwitchRow label="Internet" hint={capHint('network', 'Internet only; your computer and local network stay blocked.')}
            value={s?.network ?? true} disabled={busy || !s} onValueChange={v => save({ network: v })} testID="access-network" />
          <SwitchRow label="SSH" hint={capHint('ssh', 'Only through an access grant you approve.')}
            value={s?.ssh ?? true} disabled={busy || !s} onValueChange={v => save({ ssh: v })} testID="access-ssh" />
          <SwitchRow label="Docker" hint={capHint('docker', "Only through an access grant you approve; full control of the host's containers.")}
            value={s?.docker ?? true} disabled={busy || !s} onValueChange={v => save({ docker: v })} testID="access-docker" />
          <SwitchRow label="Window sharing" hint="The agent can ask to see and record one window. You pick it in Mu on a desktop browser. Pictures go to the model provider, secrets included."
            value={s?.window ?? false} disabled={busy || !s} onValueChange={v => save({ window: v })} testID="access-window" />
          <SwitchRow label="Resource limits" hint="CPU time and file size capped. Turn off for long builds or training runs."
            value={s?.limits ?? true} disabled={busy || !s} onValueChange={v => save({ limits: v })} testID="access-limits" />
        </Section>

        {devices.length ? (
          <Section title="GPUs and accelerators">
            {devices.map(d => {
              const picked = s?.pci_devices.includes(d.address) ?? false;
              return (
                <SwitchRow key={d.address} label={d.name} hint={d.usable ? `${d.address} · ${d.driver}` : `${d.address} · no usable device node`}
                  value={picked} disabled={busy || !s || (!d.usable && !picked)} testID={`access-device-${d.address}`}
                  onValueChange={v => save({ pci_devices: v ? [...(s?.pci_devices ?? []), d.address] : (s?.pci_devices ?? []).filter(a => a !== d.address) })} />
              );
            })}
          </Section>
        ) : null}

        <Section title="Requests and grants">
          <Rows empty="No access requests.">
            {pending.map(g => (
              <Row key={g.id} status="waiting" title={describeGrant(g)} sub={g.reason} testID={`access-pending-${g.id}`}
                actions={<>
                  <Button small variant="secondary" label="Approve read-only" disabled={busy} onPress={() => decide(g.id, 'approve', 'ro')} testID={`access-approve-ro-${g.id}`} />
                  <Button small variant="secondary" label="Approve" disabled={busy} onPress={() => decide(g.id, 'approve')} testID={`access-approve-${g.id}`} />
                  <Button small variant="ghost" label="Deny" disabled={busy} onPress={() => decide(g.id, 'deny')} testID={`access-deny-${g.id}`} />
                </>} />
            ))}
            {active.map(g => (
              <Row key={g.id} status="done" title={describeGrant(g)} sub={remainingLabel(g.remaining_seconds)} testID={`access-active-${g.id}`}
                actions={<Button small variant="ghost" label="Revoke" disabled={busy} onPress={() => decide(g.id, 'revoke')} testID={`access-revoke-${g.id}`} />} />
            ))}
          </Rows>
        </Section>

        <Section title="Advanced">
          <SwitchRow label="Unconfined" hint="Run this workspace session's shell without the sandbox. Only for working on Mu itself."
            value={s?.unconfined ?? false} disabled={busy || !s} onValueChange={v => save({ unconfined: v })} testID="access-unconfined" />
          <Field label="Extra read-only folders" hint="One per line. Secret locations are refused.">
            <TextField value={folders} onChangeText={setFolders} multiline testID="access-folders" />
          </Field>
          <Field label="Environment variables" hint="Names only; values come from this computer. Provider keys are refused.">
            <TextField value={env} onChangeText={setEnv} autoCapitalize="none" testID="access-env" />
          </Field>
          <Field label="Default grant length (minutes)" optional>
            <TextField value={minutes} onChangeText={setMinutes} keyboardType="number-pad" testID="access-minutes" />
          </Field>
          <Button label="Save" disabled={busy || !s} testID="access-save" onPress={() => save({
            ro_paths: folders.split('\n').map(x => x.trim()).filter(Boolean),
            env: env.split(',').map(x => x.trim()).filter(Boolean),
            grant_minutes: minutes.trim() ? Number(minutes) : null,
          })} />
        </Section>
      </ScrollView>
    </View>
  );
}

function Section({ title, lede, children }: { title: string; lede?: string; children?: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <Text variant="title3" accessibilityRole="header">{title}</Text>
      {lede ? <Text variant="caption" tone="ink3">{lede}</Text> : null}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  pad: { padding: spacing.base },
  body: { padding: spacing.base, gap: spacing.lg },
  section: { gap: spacing.md },
  folder: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.xs },
});
