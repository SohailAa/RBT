import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { randomUUID } from 'expo-crypto';
import * as ScreenCapture from 'expo-screen-capture';
import { api, ApiError } from './api';
import type { FieldAppointment, FieldClient, FieldIdentity, FieldSession } from '../../../packages/api-contract/field';

const colors = { paper: '#f3f7f3', panel: '#ffffff', dark: '#0a241a', ink: '#143427', muted: '#426255', green: '#176346', line: '#cbdcd2', rust: '#932d28' };
const prompts: Record<string, string> = {
  I: 'Independent', V: 'Verbal', G: 'Gestural', Vi: 'Visual', M: 'Model', PP: 'Partial physical', P: 'Full physical', INC: 'Incorrect', N: 'No response', NA: 'Not presented'
};
type Pending = { route: 'start' | 'pause' | 'trials' | 'abc' | 'undo' | 'behavior-events' | 'end'; id: number; key: string; body: object };
type Undo = { id: number; table: 'trials' | 'abc_logs' | 'behavior_events' };

function dayKey(date = new Date()) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}
function clock(seconds: number) {
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}
function Button({ title, action, secondary = false, disabled = false }: { title: string; action: () => void; secondary?: boolean; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" disabled={disabled} onPress={action}
    style={({ pressed }) => [s.button, secondary && s.outline, (disabled || pressed) && s.dim]}>
    <Text style={[s.buttonText, secondary && s.outlineText]}>{title}</Text>
  </Pressable>;
}

function Workspace() {
  const { width } = useWindowDimensions();
  const wide = width >= 760;
  const [identity, setIdentity] = useState<FieldIdentity | null>(null);
  const [appointments, setAppointments] = useState<FieldAppointment[]>([]);
  const [clients, setClients] = useState<FieldClient[]>([]);
  const [active, setActive] = useState<{ id: number; client_name: string }[]>([]);
  const [session, setSession] = useState<FieldSession | null>(null);
  const [tab, setTab] = useState<'today' | 'clients' | 'session'>('today');
  const [busy, setBusy] = useState(false);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [checking, setChecking] = useState(true);
  const [screenReady, setScreenReady] = useState(false);
  const [message, setMessage] = useState('');
  const [success, setSuccess] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState('');
  const [code, setCode] = useState('');
  const [abc, setAbc] = useState({ antecedent: '', behavior: '', consequence: '', perceived_function: '' });
  const [capture, setCapture] = useState(false);
  const [undo, setUndo] = useState<Undo | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const inFlight = useRef(false);
  const lifecycle = useRef(0);
  const lastTouch = useRef(Date.now());
  const sessionId = useRef<number | null>(null);

  function clearClinical() {
    setIdentity(null); setClients([]); setAppointments([]); setSession(null); setActive([]);
    setPending(null); setUndo(null); setCapture(false); setSuccess('');
    setAbc({ antecedent: '', behavior: '', consequence: '', perceived_function: '' });
  }
  function lock() {
    lifecycle.current++;
    sessionId.current = null;
    clearClinical();
    setTab('today'); setChecking(false); setCode(''); setChallenge(''); setPassword('');
    void api.signOut().catch(() => {});
  }
  function errorText(error: unknown) {
    return error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';
  }
  function report(error: unknown, authenticated = true) {
    if (authenticated && error instanceof ApiError && (error.status === 401 || error.code === 'CLINIC_ACCESS_RESTRICTED')) lock();
    setMessage(errorText(error));
  }
  async function loadToday(version = lifecycle.current) {
    const [nextAppointments, nextClients, open] = await Promise.all([api.appointments(dayKey()), api.clients(), api.active()]);
    if (version === lifecycle.current) {
      setAppointments(nextAppointments); setClients(nextClients); setActive(open.items);
    }
  }
  async function reopen() {
    const version = ++lifecycle.current;
    setChecking(true);
    setMessage('');
    try {
      const user = await api.me();
      if (version !== lifecycle.current) return;
      setIdentity(user);
      await loadToday(version);
      if (sessionId.current) {
        const stored = await api.session(sessionId.current);
        if (version === lifecycle.current) setSession(stored);
      }
    } catch (error) {
      if (version !== lifecycle.current) return;
      if (error instanceof ApiError && error.status === 401) { clearClinical(); sessionId.current = null; setTab('today'); }
      else report(error);
    } finally { if (version === lifecycle.current) setChecking(false); }
  }

  useEffect(() => {
    async function protect() {
      try {
        await ScreenCapture.preventScreenCaptureAsync();
        if (Platform.OS === 'ios') await ScreenCapture.enableAppSwitcherProtectionAsync(1);
        setScreenReady(true);
      } catch {
        setMessage('Screen protection is unavailable on this device.');
      }
    }
    void protect();
    const subscription = AppState.addEventListener('change', state => {
      setForeground(state === 'active');
      if (state !== 'active') { lifecycle.current++; setChecking(true); }
      else if (Date.now() - lastTouch.current >= 15 * 60 * 1000) lock();
      else void reopen();
    });
    if (AppState.currentState === 'active') void reopen();
    const idle = setInterval(() => {
      if (Date.now() - lastTouch.current >= 15 * 60 * 1000) lock();
    }, 15000);
    return () => { subscription.remove(); clearInterval(idle); };
  }, []);

  useEffect(() => {
    if (!session) return;
    const received = Date.now();
    const tick = () => setElapsed(session.elapsed_seconds + (session.paused || session.end ? 0 : Math.floor((Date.now() - received) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [session]);

  async function signIn() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setMessage('');
    const version = lifecycle.current;
    try {
      if (!challenge) {
        setPassword('');
        const response = await api.login(email.trim(), password);
        if (version === lifecycle.current) setChallenge(response.mfa_challenge);
      } else {
        const user = await api.verify(challenge, code.trim());
        if (version !== lifecycle.current) return;
        setIdentity(user);
        setChallenge(''); setCode('');
        await loadToday(version);
      }
    } catch (error) { if (version === lifecycle.current) report(error, false); }
    finally { inFlight.current = false; setBusy(false); }
  }

  async function submit(action: Pending) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(action); setBusy(true); setMessage(''); setSuccess('');
    const version = lifecycle.current;
    try {
      const result = action.route === 'start'
        ? await api.start(action.id, action.key)
        : await api.save(action.id, action.route, action.body, action.key);
      if (version !== lifecycle.current) return;
      const id = result.session_id;
      sessionId.current = id;
      setPending(null); setTab('session');
      if (action.route === 'abc') {
        setAbc({ antecedent: '', behavior: '', consequence: '', perceived_function: '' });
        setCapture(false);
      }
      const undoTable = { trials: 'trials', abc: 'abc_logs', 'behavior-events': 'behavior_events' } as const;
      if ('id' in result && typeof result.id === 'number' && (action.route === 'trials' || action.route === 'abc' || action.route === 'behavior-events')) {
        setUndo({ id: result.id, table: undoTable[action.route] });
      } else if (action.route === 'undo' || action.route === 'end' || action.route === 'start') setUndo(null);
      setSuccess(action.route === 'end' ? 'Session ended and saved.' : 'Saved to the clinical record.');
      if (action.route === 'start') setSession(null);
      if (action.route === 'end') setActive(items => items.filter(item => item.id !== id));
      const current = await api.session(id);
      if (version === lifecycle.current) setSession(current);
    } catch (error) {
      if (version !== lifecycle.current) return;
      if (error instanceof ApiError && error.status > 0 && error.status < 500) setPending(null);
      report(error);
    } finally { inFlight.current = false; setBusy(false); }
  }
  async function openActive(id: number) {
    if (inFlight.current || pending) return;
    inFlight.current = true;
    const version = lifecycle.current;
    setBusy(true); setMessage('');
    try {
      const current = await api.session(id);
      if (version !== lifecycle.current) return;
      sessionId.current = id;
      setSession(current); setCapture(false); setUndo(null); setTab('session');
    } catch (error) { if (version === lifecycle.current) report(error); }
    finally { setBusy(false); inFlight.current = false; }
  }

  function run(route: Pending['route'], id: number, body: object = {}) {
    if (!pending) void submit({ route, id, body, key: randomUUID() });
  }
  const disabled = busy || !!pending;
  const handleTouch = () => { lastTouch.current = Date.now(); return false; };

  if (!foreground || checking || !screenReady) return <SafeAreaView style={[s.safe, s.center]}>
    <Text style={s.title}>EBA Field</Text>
    {!!message && <Text style={s.error} accessibilityRole="alert">{message}</Text>}
    {!message && <ActivityIndicator color={colors.green} accessibilityLabel="Checking device session" />}
  </SafeAreaView>;

  if (!identity) return <SafeAreaView style={s.safe}>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.auth} onStartShouldSetResponderCapture={handleTouch}>
      <View style={s.hero}><Text style={s.eyebrow}>EFFECTIVE BEHAVIORAL APPROACH</Text>
        <Text style={s.heroTitle}>EBA Field</Text><Text style={s.heroBody}>Your schedule and clinical sessions.</Text></View>
      <View style={s.card}><Text style={s.section}>{challenge ? 'Verify your sign-in' : 'Staff sign-in'}</Text>
        {challenge ? <>
          <Text style={s.description}>Enter a code from your authenticator or use a recovery code.</Text>
          <TextInput value={code} onChangeText={setCode} accessibilityLabel="MFA code" autoCapitalize="none" autoCorrect={false}
            secureTextEntry placeholder="Authenticator or recovery code" style={s.input} onSubmitEditing={() => void signIn()} />
        </> : <>
          <TextInput value={email} onChangeText={setEmail} accessibilityLabel="Work email" keyboardType="email-address"
            autoCapitalize="none" autoCorrect={false} autoComplete="email" placeholder="Work email" style={s.input} />
          <TextInput value={password} onChangeText={setPassword} accessibilityLabel="Password" secureTextEntry
            autoComplete="current-password" placeholder="Password" style={s.input} onSubmitEditing={() => void signIn()} />
        </>}
        {!!message && <Text accessibilityRole="alert" style={s.error}>{message}</Text>}
        <Button title={busy ? 'Please wait…' : challenge ? 'Verify and sign in' : 'Continue'} action={() => void signIn()}
          disabled={busy || (challenge ? !code.trim() : !email.trim() || !password)} />
        {!!challenge && <Button title="Back to sign-in" secondary action={() => { setChallenge(''); setCode(''); setMessage(''); }} disabled={busy} />}
        <Text style={s.description}>Set up MFA and recover your account on the clinical website.</Text>
      </View>
    </ScrollView>
  </SafeAreaView>;

  return <SafeAreaView style={s.safe} onStartShouldSetResponderCapture={handleTouch}>
    <View style={s.top}><Text style={s.wordmark}>EBA Field</Text><Button title="Sign out" secondary action={lock} /></View>
    <View style={s.nav}>
      <Button title="Today" secondary={tab !== 'today'} action={() => setTab('today')} />
      <Button title="Caseload" secondary={tab !== 'clients'} action={() => setTab('clients')} />
      {sessionId.current !== null && <Button title="Session" secondary={tab !== 'session'} action={() => setTab('session')} />}
    </View>
    <ScrollView contentContainerStyle={[s.content, wide && s.wide]} keyboardShouldPersistTaps="handled">
      {!!message && <View style={s.notice}><Text accessibilityRole="alert" style={s.error}>{message}</Text>
        {pending && <Button title="Retry the same save" action={() => void submit(pending)} disabled={busy} />}</View>}
      {!!success && <Text accessibilityLiveRegion="polite" style={s.saved}>{success}</Text>}
      {tab === 'today' && <>
        <View style={s.hero}><Text style={s.eyebrow}>{new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}</Text>
          <Text style={s.heroTitle}>Today</Text><Text style={s.heroBody}>{identity.name}</Text></View>
        {!!active.length && <View style={s.card}>
          <Text style={s.section}>In progress</Text>
          {active.map(item => <Button key={item.id} title={'Resume ' + item.client_name} secondary disabled={disabled}
            action={() => void openActive(item.id)} />)}
        </View>}
        <View style={s.row}><Text style={s.section}>Appointments</Text>
          <Button title="Refresh" secondary action={() => { setMessage(''); void loadToday().catch(error => report(error)); }} /></View>
        <View style={wide ? s.grid : s.stack}>
          {!appointments.length && <Text style={s.description}>No assigned appointments today.</Text>}
          {appointments.slice().sort((a, b) => a.start.localeCompare(b.start)).map(item =>
            <View key={item.id} style={[s.card, wide && s.tile]}>
              <Text style={s.section}>{item.client_name}</Text>
              <Text style={s.description}>{item.start.slice(11, 16)} – {item.end?.slice(11, 16)} · {item.status.replaceAll('_', ' ')}</Text>
              <Button title="Open session" action={() => run('start', item.id)} disabled={disabled} />
            </View>)}
        </View>
      </>}
      {tab === 'clients' && <>
        <Text style={s.title}>Assigned clients</Text>
        <View style={wide ? s.grid : s.stack}>
          {!clients.length && <Text style={s.description}>No clients are assigned to you.</Text>}
          {clients.map(item => <View key={item.id} style={[s.card, wide && s.tile]}><Text style={s.section}>{item.name}</Text></View>)}
        </View>
      </>}
      {tab === 'session' && !session && <Button title="Reload session" secondary action={() => {
        const version = lifecycle.current;
        if (sessionId.current) void api.session(sessionId.current).then(data => {
          if (version === lifecycle.current) setSession(data);
        }).catch(error => { if (version === lifecycle.current) report(error); });
      }} />}
      {tab === 'session' && session && <>
        <View style={s.hero}><Text style={s.eyebrow}>{session.end ? 'COMPLETE' : session.paused ? 'PAUSED' : 'LIVE SESSION'}</Text>
          <Text style={s.heroTitle}>{session.client.name}</Text><Text style={s.clock} accessibilityLabel={'Elapsed ' + clock(elapsed)}>{clock(elapsed)}</Text>
          <Text style={s.heroBody}>Confirmed {new Date(session.server_time).toLocaleTimeString()}</Text></View>
        {!session.end && <>
          <View style={s.nav}>
            <Button title={session.paused ? 'Resume' : 'Pause'} action={() => run('pause', session.id, { action: session.paused ? 'end' : 'start' })} disabled={disabled} />
            <Button title="Capture ABC" action={() => setCapture(!capture)} secondary disabled={disabled} />
            {undo && <Button title="Undo last entry" action={() => run('undo', session.id, { target_table: undo.table, target_id: undo.id })} secondary disabled={disabled} />}
          </View>
          {capture && <View style={s.card}><Text style={s.section}>ABC observation</Text>
            {(['antecedent', 'behavior', 'consequence'] as const).map(field =>
              <TextInput key={field} value={abc[field]} onChangeText={value => setAbc({ ...abc, [field]: value })}
                accessibilityLabel={field} placeholder={field[0].toUpperCase() + field.slice(1)} maxLength={1500} multiline style={s.input} />)}
            <Text style={s.description}>Perceived function</Text><View style={s.grid}>
              {['Escape', 'Attention', 'Tangible', 'Sensory'].map(fn =>
                <Button key={fn} title={fn} action={() => setAbc({ ...abc, perceived_function: fn })} secondary={abc.perceived_function !== fn} />)}
            </View>
            <Button title="Save observation" action={() => run('abc', session.id, abc)}
              disabled={disabled || Object.values(abc).some(value => !value.trim())} />
          </View>}
          <View style={wide ? s.grid : s.stack}>
            <View style={[s.card, wide && s.tile]}><Text style={s.section}>Skill trials</Text>
              {!session.goals.length && <Text style={s.description}>No active targets.</Text>}
              {session.goals.map(goal => <View key={goal.id} style={s.goal}><Text style={s.sectionSmall}>{goal.title}</Text>
                <View style={s.grid}>{goal.prompts.map(level => <Button key={level} title={prompts[level] || level} secondary
                  disabled={disabled} action={() => run('trials', session.id, { goal_id: goal.id, level })} />)}</View></View>)}
            </View>
            <View style={[s.card, wide && s.tile]}><Text style={s.section}>Behavior counts</Text>
              {!session.behaviors.length && <Text style={s.description}>No active frequency targets.</Text>}
              {session.behaviors.map(item => <Button key={item.id} title={'Record ' + item.name} secondary disabled={disabled}
                action={() => run('behavior-events', session.id, { behavior_id: item.id })} />)}
            </View>
          </View>
          <Button title="End session" secondary disabled={disabled} action={() => Alert.alert('End this session?', 'The clinical record will save the end time.',
            [{ text: 'Keep going', style: 'cancel' }, { text: 'End session', style: 'destructive', onPress: () => run('end', session.id) }])} />
        </>}
      </>}
      {busy && <ActivityIndicator color={colors.green} accessibilityLabel="Saving or loading" />}
    </ScrollView>
  </SafeAreaView>;
}

export default function App() {
  return <SafeAreaProvider><Workspace /></SafeAreaProvider>;
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.paper },
  center: { justifyContent: 'center', alignItems: 'center', padding: 24, gap: 16 },
  auth: { width: '100%', maxWidth: 520, alignSelf: 'center', padding: 20, paddingTop: 38, gap: 16 },
  content: { padding: 16, paddingBottom: 36, gap: 16, width: '100%', maxWidth: 1140, alignSelf: 'center' },
  wide: { paddingHorizontal: 28 },
  hero: { backgroundColor: colors.dark, padding: 26, borderRadius: 24, gap: 9 },
  heroTitle: { color: colors.panel, fontSize: 36, fontWeight: '800' },
  heroBody: { color: '#cbebdb', fontSize: 16 },
  eyebrow: { color: '#8ae0b6', fontSize: 13, fontWeight: '700', letterSpacing: 1.2 },
  title: { color: colors.ink, fontSize: 29, fontWeight: '800' },
  clock: { color: '#ffffff', fontSize: 37, fontWeight: '700', fontVariant: ['tabular-nums'] },
  top: { paddingHorizontal: 16, paddingVertical: 6, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
  wordmark: { fontSize: 24, color: colors.ink, fontWeight: '800', flexShrink: 1 },
  nav: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, paddingVertical: 6, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  stack: { gap: 12 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 12 },
  tile: { flex: 1, minWidth: 270 },
  card: { backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 18, padding: 16, gap: 12 },
  section: { fontSize: 21, color: colors.ink, fontWeight: '700', flexShrink: 1 },
  sectionSmall: { fontSize: 16, color: colors.ink, fontWeight: '700' },
  description: { fontSize: 16, lineHeight: 23, color: colors.muted },
  goal: { borderTopWidth: 1, borderTopColor: colors.line, paddingVertical: 12, gap: 10 },
  input: { minHeight: 52, borderColor: colors.line, borderWidth: 1, borderRadius: 12, fontSize: 16, padding: 13, color: colors.ink },
  button: { borderColor: colors.green, borderWidth: 1, backgroundColor: colors.green, borderRadius: 12,
    paddingHorizontal: 15, paddingVertical: 12, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  outline: { backgroundColor: colors.panel, borderColor: colors.line },
  dim: { opacity: 0.55 },
  buttonText: { fontWeight: '700', color: '#fff', fontSize: 15, textAlign: 'center' },
  outlineText: { color: colors.green },
  error: { color: colors.rust, fontSize: 16 },
  notice: { backgroundColor: '#fff3ee', borderRadius: 12, padding: 14, gap: 10 },
  saved: { color: colors.green, paddingHorizontal: 4, fontSize: 15, fontWeight: '700' }
});
