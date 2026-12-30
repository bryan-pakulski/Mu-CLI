// Settings (documentation/plans/mobile_parity.md §6 Settings), the web's settings page on a phone:
//   Appearance  theme cards (Wash and the palettes, each with a light and a dark side), scenery
//               (Wash only: Classic or a watercolour pack), light or dark, glass strength (Wash
//               only), Reduce decoration
//   Devices     this phone's pairing (the computer lists and revokes devices)
//   Areas       each area keeps its own settings beside its work
// Session-level settings (mode, model, effort, plan, auto-approve, variables) live with the
// conversation: the composer foot and the Chat ⋯ menu.

import React, { useEffect, useState } from 'react';
import { Image, ScrollView, StyleSheet, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { devicesApi, type PairedDevice } from '../api/devices';
import { accessApi, CAPABILITY_LABELS, checkStatus, describeGrant, grantsApi, healthSummary, mergeGrant, remainingLabel, sandboxApi, type SandboxGrant, type SandboxHealth, type SessionAccessSettings, type WorkspaceOptIns } from '../api/sandbox';
import { useConnectionStore } from '../store/connection';
import { TEXT_SCALE_RANGE, useTheme, type ThemePreference } from '../theme/ThemeContext';
import { ACCENTS, PALETTES, SCENERY, accentLabel, accentTone, paletteLabel, paletteNote, radii, sceneryAccent, sceneryLabel, sceneryNote, spacing, washColors, type AccentName, type PaletteName, type SceneryName } from '../theme/tokens';
import { Button, PageHeader, Pressable, Row, Rows, Segmented, Slider, SwitchRow, Text } from '../ui';
import { washArt } from '../ui/WashBackground';
import { BaseColorField } from '../components/BaseColorField';

const GLASS_STOPS = [0, 20, 40, 60, 80, 100].map(v => ({ value: String(v), label: v === 0 ? 'Off' : `${v}%` }));
// Text size stops from tokens.json density.text_scale (85–120 in steps of 5).
const TEXT_STOPS: Array<{ value: string; label: string }> = [];
for (let v = TEXT_SCALE_RANGE.min; v <= TEXT_SCALE_RANGE.max; v += TEXT_SCALE_RANGE.step) {
  TEXT_STOPS.push({ value: String(v), label: `${v}%` });
}

export function SettingsScreen() {
  const navigation = useNavigation<any>();
  const { colors, preference, setPreference, reduceDecoration, setReduceDecoration, palette, setPalette, sceneryChoice, setScenery, accentChoice, setAccent, glass, setGlass, textScale, setTextScale, baseColors, setBaseColor } = useTheme();
  const { baseUrl, isConnected, pairingRequired } = useConnectionStore();
  const [me, setMe] = useState<PairedDevice | null>(null);
  const [sandbox, setSandbox] = useState<SandboxHealth | null>(null);
  // Defaults every session starts from (mu/sandbox/session_access.py); each session can override.
  const [defaults, setDefaults] = useState<SessionAccessSettings | null>(null);
  const [sandboxRunning, setSandboxRunning] = useState(false);
  // Access grants (mu/sandbox/grants.py): agents only ask; the operator decides here.
  const [grants, setGrants] = useState<SandboxGrant[]>([]);
  const [optins, setOptins] = useState<Record<string, WorkspaceOptIns>>({});
  const [grantBusy, setGrantBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!isConnected || pairingRequired) { setGrants([]); return undefined; }
    let cancelled = false;
    grantsApi.list().then(list => { if (!cancelled) setGrants(list.filter(g => g.status === 'pending' || g.status === 'active')); }).catch(() => undefined);
    const sub = grantsApi.subscribe(grant => { if (!cancelled && grant) setGrants(list => mergeGrant(list, grant)); });
    return () => { cancelled = true; sub.close(); };
  }, [baseUrl, isConnected, pairingRequired]);

  const decideGrant = async (id: string, action: 'approve' | 'approve-ro' | 'deny' | 'revoke') => {
    setGrantBusy(id);
    try {
      const grant = action === 'deny' ? await grantsApi.deny(id)
        : action === 'revoke' ? await grantsApi.revoke(id)
        : await grantsApi.approve(id, action === 'approve-ro' ? { mode: 'ro' } : {});
      setGrants(list => mergeGrant(list, grant));
    } catch { /* the live event or next load shows the real state */ }
    finally { setGrantBusy(null); }
  };

  useEffect(() => {
    if (!isConnected || pairingRequired) { setSandbox(null); return undefined; }
    let cancelled = false;
    sandboxApi.get().then(s => { if (!cancelled) setSandbox(s); }).catch(() => undefined);
    sandboxApi.optins().then(o => { if (!cancelled) setOptins(o); }).catch(() => undefined);
    accessApi.defaults().then(d => { if (!cancelled) setDefaults(d); }).catch(() => undefined);
    const sub = sandboxApi.subscribe(s => { if (!cancelled) setSandbox(s); });
    return () => { cancelled = true; sub.close(); };
  }, [baseUrl, isConnected, pairingRequired]);

  const saveDefault = async (patch: Partial<SessionAccessSettings>) => {
    try { setDefaults(await accessApi.saveDefaults(patch)); } catch { /* the switch snaps back to the saved value */ }
  };

  const rerunSandbox = async () => {
    setSandboxRunning(true);
    try { setSandbox(await sandboxApi.run()); } catch { /* the snapshot stays as it was */ }
    finally { setSandboxRunning(false); }
  };
  const server = baseUrl.replace(/^https?:\/\//, '');

  useEffect(() => {
    let cancelled = false;
    if (!isConnected || pairingRequired) { setMe(null); return () => { cancelled = true; }; }
    devicesApi.whoami(baseUrl).then(d => { if (!cancelled) setMe(d); }).catch(() => { if (!cancelled) setMe(null); });
    return () => { cancelled = true; };
  }, [baseUrl, isConnected, pairingRequired]);

  // The nearest stop, so a web-set 65% still shows a selection.
  const glassStop = String(Math.round(glass / 20) * 20);
  const go = (name: string, params?: object) => () => navigation.navigate(name, params);

  return (
    <View style={{ flex: 1 }} testID="settings-screen">
      <PageHeader title="Settings" back={navigation.canGoBack?.() ? { label: 'Back', onPress: () => navigation.goBack() } : undefined} state={[{ text: `${paletteLabel(palette)} theme`, tone: '' }, { text: isConnected ? `connected to ${server}` : 'not connected', tone: isConnected ? 'quiet' : 'attention' }]} />
      <ScrollView contentContainerStyle={styles.content}>
        <Section title="Appearance" lede="How μcli looks on this phone.">
          <View style={styles.themes} accessibilityRole="radiogroup" accessibilityLabel="Theme">
            {([null, ...PALETTES] as Array<PaletteName | null>).map(name => (
              <ThemeCard key={name ?? 'wash'} name={name} selected={palette === name} onPress={() => setPalette(name)} />
            ))}
          </View>
          {palette == null ? (
            <View style={styles.setting} testID="scenery-setting">
              <Text variant="label">Scenery</Text>
              <Text variant="caption" tone="ink3">The watercolour behind the glass. Classic gives each place its own; a pack paints them all and brings its colour.</Text>
              <View style={styles.themes} accessibilityRole="radiogroup" accessibilityLabel="Scenery">
                {([null, ...SCENERY] as Array<SceneryName | null>).map(name => (
                  <SceneryCard key={name ?? 'classic'} name={name} selected={sceneryChoice === name} onPress={() => setScenery(name)} />
                ))}
              </View>
            </View>
          ) : null}
          <View style={styles.setting}>
            <Text variant="label">Light or dark</Text>
            <Text variant="caption" tone="ink3">System follows the phone. Every theme has both.</Text>
            <Segmented<ThemePreference>
              accessibilityLabel="Light or dark"
              testID="theme-preference"
              value={preference}
              onChange={setPreference}
              options={[
                { value: 'system', label: 'System', testID: 'theme-system' },
                { value: 'paper', label: 'Light', testID: 'theme-paper' },
                { value: 'dusk', label: 'Dark', testID: 'theme-dusk' },
              ]}
            />
          </View>
          <View style={styles.setting} testID="accent-setting">
            <Text variant="label">Accent</Text>
            <Text variant="caption" tone="ink3">The colour of links, selection and primary actions. Automatic gives each place its own.</Text>
            <View style={styles.accents} accessibilityRole="radiogroup" accessibilityLabel="Accent">
              {([null, ...ACCENTS] as Array<AccentName | null>).map(choice => (
                <AccentChip key={choice ?? 'auto'} name={choice} selected={accentChoice === choice} onPress={() => setAccent(choice)} />
              ))}
            </View>
          </View>
          {palette == null ? (
            <>
              <BaseColorField side="paper" label="Light background" value={baseColors.paper} onChange={setBaseColor} />
              <BaseColorField side="dusk" label="Dark background" value={baseColors.dusk} onChange={setBaseColor} />
            </>
          ) : null}
          {palette == null ? (
            <View style={styles.setting} testID="glass-setting">
              <Text variant="label">Glass</Text>
              <Text variant="caption" tone="ink3">How much of the watercolour shows through the page. Text stays readable at every setting.</Text>
              <Slider stops={GLASS_STOPS} value={glassStop} onChange={v => setGlass(Number(v))} accessibilityLabel="Glass" disabled={reduceDecoration} />
            </View>
          ) : null}
          <View style={styles.setting} testID="text-scale-setting">
            <Text variant="label">Text size</Text>
            <Text variant="caption" tone="ink3">Smaller fits more on screen. Applies on top of the phone's own font size.</Text>
            <Slider stops={TEXT_STOPS} value={String(textScale)} onChange={v => setTextScale(Number(v))} accessibilityLabel="Text size" />
          </View>
          <SwitchRow label="Reduce decoration" hint="A flat colour instead of the watercolour around the page."
            value={reduceDecoration} onValueChange={setReduceDecoration} testID="reduce-decoration" />
        </Section>

        <Section title="Devices" lede="Anything not on the computer running μcli signs in by pairing.">
          <Rows>
            <Row testID="settings-pair" status={pairingRequired ? 'waiting' : me ? 'done' : undefined}
              title={me ? `This phone: ${me.name}` : pairingRequired ? 'This phone needs pairing' : 'Pair with mucli'}
              sub={me ? 'Signed in. Sign out here, or revoke it from Settings → Devices on the computer.' : 'Scan the code from Settings → Devices on the computer.'}
              onPress={go('Pair')} />
          </Rows>
        </Section>

        <Section title="Sandbox" lede={healthSummary(sandbox)}>
          <Rows label="Sandbox capabilities" testID="sandbox-caps">
            {sandbox ? Object.entries(sandbox.capabilities).map(([key, cap]) => (
              <Row key={key} testID={`sandbox-cap-${key}`} status={cap.available ? 'done' : 'failed'}
                title={CAPABILITY_LABELS[key] ?? key} sub={cap.available ? 'On' : `Off: ${cap.reason}`} />
            )) : null}
          </Rows>
          <Rows label="Sandbox checks" testID="sandbox-checks">
            {sandbox ? sandbox.checks.map(check => (
              <Row key={check.id} testID={`sandbox-check-${check.id}`} status={checkStatus(check.status)}
                title={check.title} sub={check.status === 'ok' || !check.fix ? check.detail : `${check.detail} · ${check.fix}`} />
            )) : null}
          </Rows>
          <Button small variant="secondary" label={sandboxRunning ? 'Checking…' : 'Re-run checks'} loading={sandboxRunning}
            disabled={!isConnected || sandboxRunning} onPress={rerunSandbox} testID="sandbox-run" />
        </Section>

        <Section title="Defaults for new sessions" lede="Each session can change these in its Access screen.">
          <Text variant="eyebrow" tone="ink3">Toolchains</Text>
            <SwitchRow label="Toolchains" hint="Read-only pyenv, cargo, rustup and ~/.local, so builds work." value={defaults?.toolchains ?? true} disabled={!defaults}
              onValueChange={v => saveDefault({ toolchains: v })} testID="defaults-toolchains" />
          <Text variant="eyebrow" tone="ink3">Shell &amp; network</Text>
            <SwitchRow label="Shell" hint="Sandboxed bash." value={defaults?.bash ?? true} disabled={!defaults}
              onValueChange={v => saveDefault({ bash: v })} testID="defaults-bash" />
            <SwitchRow label="Internet" hint="Internet only; your computer and local network stay blocked." value={defaults?.network ?? true} disabled={!defaults}
              onValueChange={v => saveDefault({ network: v })} testID="defaults-network" />
            <SwitchRow label="SSH" hint="Only through an access grant you approve." value={defaults?.ssh ?? true} disabled={!defaults}
              onValueChange={v => saveDefault({ ssh: v })} testID="defaults-ssh" />
            <SwitchRow label="Docker" hint="Only through an access grant you approve." value={defaults?.docker ?? true} disabled={!defaults}
              onValueChange={v => saveDefault({ docker: v })} testID="defaults-docker" />
            <SwitchRow label="Window sharing" hint="The agent can ask to see one window you pick in a desktop browser." value={defaults?.window ?? false} disabled={!defaults}
              onValueChange={v => saveDefault({ window: v })} testID="defaults-window" />
            <SwitchRow label="Resource limits" hint="CPU-time and file-size caps. Off for long builds or training." value={defaults?.limits ?? true} disabled={!defaults}
              onValueChange={v => saveDefault({ limits: v })} testID="defaults-limits" />
        </Section>

        <Section title="Workspace opt-ins" lede="What a workspace's shell always gets. Edit these in Settings → Sandbox on the web.">
          <Rows>
            {Object.keys(optins).length === 0 ? (
              <Row title="No workspace opt-ins" testID="optins-empty" />
            ) : Object.entries(optins).sort(([a], [b]) => a.localeCompare(b)).map(([folder, o]) => (
              <Row key={folder} title={folder} testID={`optins-${folder}`}
                sub={`env: ${o.env.join(', ') || 'none'} · read-only: ${o.ro_paths.join(', ') || 'none'}`} />
            ))}
          </Rows>
        </Section>

        <Section title="Access grants" lede={grants.length ? 'Temporary access an agent asked for. Every grant expires.' : 'No agent has asked for access outside its session.'}>
          <Rows>
            {grants.map(g => (
              <Row key={g.id} testID={`grant-${g.id}`} status={g.status === 'pending' ? 'waiting' : 'done'}
                title={describeGrant(g)}
                sub={g.status === 'pending' ? `${g.scope} · ${Math.round(g.seconds / 60)} min · ${g.reason}` : `${g.scope} · ${remainingLabel(g.remaining_seconds)}`} />
            ))}
          </Rows>
          {grants.map(g => g.status === 'pending' ? (
            <View key={`act-${g.id}`} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
              {g.kind === 'path' && g.mode === 'rw' ? (
                <Button small variant="secondary" label="Approve read-only" disabled={grantBusy === g.id}
                  onPress={() => decideGrant(g.id, 'approve-ro')} testID={`grant-approve-ro-${g.id}`} />
              ) : null}
              <Button small label="Approve" disabled={grantBusy === g.id} onPress={() => decideGrant(g.id, 'approve')} testID={`grant-approve-${g.id}`} />
              <Button small variant="secondary" label="Deny" disabled={grantBusy === g.id} onPress={() => decideGrant(g.id, 'deny')} testID={`grant-deny-${g.id}`} />
            </View>
          ) : (
            <Button key={`act-${g.id}`} small variant="secondary" label="Revoke" disabled={grantBusy === g.id}
              onPress={() => decideGrant(g.id, 'revoke')} testID={`grant-revoke-${g.id}`} />
          ))}
        </Section>

        <Section title="Areas" lede="Each area keeps its own settings beside its work.">
          <Rows>
            <Row testID="area-chat" title="Chat and workspace" sub="Provider, model, tools and the workspace for the open session" onPress={go('Tabs', { screen: 'Chat', params: { openSettings: Date.now() } })} />
            <Row testID="area-work" title="Work" sub="Job rules, agents, checks and environments" onPress={go('JobSettings')} />
            <Row testID="area-orchestration" title="Orchestration" sub="Access policy, schedules, secrets and the network" onPress={go('Tabs', { screen: 'Orchestration', params: { tab: 'settings' } })} />
            <Row testID="area-pricing" title="Model pricing" sub="Prices used for cost estimates" onPress={go('Tabs', { screen: 'Insights', params: { tab: 'costs' } })} />
            <Row testID="area-connection" title="Connection" sub={server} onPress={go('Connection')} />
            <Row testID="area-providers" title="Provider and model" sub="The model for this session" onPress={go('Providers')} />
          </Rows>
        </Section>
        <Text variant="caption" tone="ink3" style={{ paddingHorizontal: spacing.xs }}>{colors.name === 'dusk' ? 'Dark' : 'Light'} · {paletteNote(palette)}</Text>
      </ScrollView>
    </View>
  );
}

function Section({ title, lede, children }: { title: string; lede: string; children: React.ReactNode }) {
  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text variant="title3" accessibilityRole="header">{title}</Text>
        <Text variant="caption" tone="ink3">{lede}</Text>
      </View>
      {children}
    </View>
  );
}

/** A theme card: both sides (light and dark) as a tiny page, the label and the note (web .w-themecard). */
function ThemeCard({ name, selected, onPress }: { name: PaletteName | null; selected: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const label = paletteLabel(name);
  return (
    <Pressable onPress={onPress} scale={false} accessibilityRole="radio" accessibilityLabel={`${label} theme`} accessibilityHint={paletteNote(name)}
      accessibilityState={{ selected, checked: selected }} testID={`palette-${name ?? 'wash'}`}
      style={[styles.card, { borderColor: selected ? colors.ink : colors.hairline, borderWidth: selected ? 2 : 1, backgroundColor: colors.surface }]}>
      <View style={styles.sides} importantForAccessibility="no-hide-descendants">
        {(['paper', 'dusk'] as const).map(side => {
          const c = washColors(side, name);
          return (
            <View key={side} style={[styles.side, { backgroundColor: c.canvas, borderColor: c.hairline }]}>
              <View style={[styles.bar, { backgroundColor: c.surface }]} />
              <View style={[styles.line, { width: '80%', backgroundColor: c.ink }]} />
              <View style={[styles.line, { width: '50%', backgroundColor: c.ink3 }]} />
              <View style={styles.dots}>
                {[c.accent, c.ok, c.attention, c.danger, c.plan].map((t, i) => <View key={i} style={[styles.dot, { backgroundColor: t.pigment }]} />)}
              </View>
            </View>
          );
        })}
      </View>
      <Text variant="label" numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

/** A scenery choice: the pack's light and dark paintings (Classic shows dawn), its accent and name. */
function SceneryCard({ name, selected, onPress }: { name: SceneryName | null; selected: boolean; onPress: () => void }) {
  const { colors } = useTheme();
  const label = sceneryLabel(name);
  const scene = name ?? 'dawn';
  return (
    <Pressable onPress={onPress} scale={false} accessibilityRole="radio" accessibilityLabel={`${label} scenery`} accessibilityHint={sceneryNote(name)}
      accessibilityState={{ selected, checked: selected }} testID={`scenery-${name ?? 'classic'}`}
      style={[styles.card, { borderColor: selected ? colors.ink : colors.hairline, borderWidth: selected ? 2 : 1, backgroundColor: colors.surface }]}>
      <View style={styles.sides} importantForAccessibility="no-hide-descendants">
        {(['paper', 'dusk'] as const).map(side => (
          <Image key={side} source={washArt(scene, side)} resizeMode="cover" style={[styles.side, styles.thumb, { borderColor: colors.hairline }]} />
        ))}
      </View>
      <View style={styles.sceneryLabel}>
        <View style={[styles.dot, styles.sceneryDot, { backgroundColor: name ? colors.pigment[sceneryAccent(name)].pigment : colors.accent.pigment }]} />
        <Text variant="label" numberOfLines={1}>{label}</Text>
      </View>
    </Pressable>
  );
}

/** An accent choice: its swatch in the current theme and its name (Automatic shows an empty ring). */
function AccentChip({ name, selected, onPress }: { name: AccentName | null; selected: boolean; onPress: () => void }) {
  const { colors, name: themeName, palette } = useTheme();
  const label = accentLabel(name);
  return (
    <Pressable onPress={onPress} scale={false} accessibilityRole="radio" accessibilityLabel={`${label} accent`}
      accessibilityState={{ selected, checked: selected }} testID={`accent-${name ?? 'auto'}`}
      style={[styles.accentChip, { borderColor: selected ? colors.ink : colors.hairline, borderWidth: selected ? 2 : 1, backgroundColor: colors.surface }]}>
      <View importantForAccessibility="no-hide-descendants" style={[styles.accentDot, name
        ? { backgroundColor: accentTone(themeName, palette, name).pigment }
        : { borderWidth: 2, borderColor: colors.hairlineStrong, backgroundColor: colors.sunken }]} />
      <Text variant="label" numberOfLines={1}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  thumb: { padding: 0, overflow: 'hidden' },
  sceneryLabel: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  sceneryDot: { width: 7, height: 7, borderRadius: 4 },
  content: { padding: spacing.base, paddingBottom: spacing['2xl'], gap: spacing.xl },
  section: { gap: spacing.md },
  sectionHead: { gap: spacing.xs },
  setting: { gap: spacing.xs },
  themes: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  accents: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  accentChip: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, width: '30%', minWidth: 100, flexGrow: 1,
    minHeight: 44, paddingHorizontal: spacing.sm, borderRadius: radii.md },
  accentDot: { width: 18, height: 18, borderRadius: 9 },
  card: { width: '31%', minWidth: 100, flexGrow: 1, borderRadius: radii.md, padding: spacing.sm, gap: spacing.xs },
  sides: { flexDirection: 'row', gap: spacing.xs },
  side: { flex: 1, height: 52, borderRadius: radii.sm, borderWidth: 1, padding: spacing.xs, gap: 3 },
  bar: { height: 8, borderRadius: radii.xs },
  line: { height: 3, borderRadius: radii.xs },
  dots: { flexDirection: 'row', gap: 2, marginTop: 'auto' },
  dot: { width: 5, height: 5, borderRadius: 3 },
});
