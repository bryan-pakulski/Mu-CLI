import AsyncStorage from '@react-native-async-storage/async-storage';
import { useConnectionStore } from '../src/store/connection';

// AsyncStorage mocked globally in jest.setup.ts

describe('Connection profiles', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useConnectionStore.setState({ baseUrl: 'http://10.0.0.1:30311', profiles: [], activeSessionName: null });
  });

  it('saves a profile per address, defaulting the name to host:port', () => {
    const store = useConnectionStore.getState();
    const home = store.saveProfile('http://10.0.0.1:30311/', 'Home');
    const work = store.saveProfile('http://100.64.0.1:30311');
    expect(home.name).toBe('Home');
    expect(work.name).toBe('100.64.0.1:30311');
    expect(useConnectionStore.getState().profiles.map(p => p.url)).toEqual(['http://10.0.0.1:30311', 'http://100.64.0.1:30311']);
  });

  it('re-saving a known address renames it instead of duplicating', () => {
    const store = useConnectionStore.getState();
    const first = store.saveProfile('http://10.0.0.1:30311', 'Home');
    const again = store.saveProfile('http://10.0.0.1:30311', 'Desk');
    expect(again.id).toBe(first.id);
    expect(useConnectionStore.getState().profiles).toEqual([{ ...first, name: 'Desk' }]);
    expect(store.saveProfile('http://10.0.0.1:30311').name).toBe('Desk');
  });

  it('renames and removes profiles', () => {
    const store = useConnectionStore.getState();
    const p = store.saveProfile('http://10.0.0.2:30311');
    store.renameProfile(p.id, '  Lab  ');
    expect(useConnectionStore.getState().profiles[0].name).toBe('Lab');
    store.renameProfile(p.id, '   ');
    expect(useConnectionStore.getState().profiles[0].name).toBe('Lab');
    store.removeProfile(p.id);
    expect(useConnectionStore.getState().profiles).toEqual([]);
  });

  it('switching server clears the session; reselecting the same server keeps it', () => {
    useConnectionStore.setState({ activeSessionName: 'int4-llm' });
    useConnectionStore.getState().setBaseUrl('http://10.0.0.1:30311/');
    expect(useConnectionStore.getState().activeSessionName).toBe('int4-llm');
    useConnectionStore.getState().setBaseUrl('http://100.64.0.1:30311');
    expect(useConnectionStore.getState().activeSessionName).toBeNull();
  });

  it('persists profiles and turns a pre-profile saved address into the first profile', async () => {
    useConnectionStore.getState().saveProfile('http://10.0.0.3:30311', 'Box');
    await useConnectionStore.getState().saveToStorage();
    const saved = JSON.parse((AsyncStorage.setItem as jest.Mock).mock.calls.at(-1)[1]);
    expect(saved.profiles).toEqual([expect.objectContaining({ name: 'Box', url: 'http://10.0.0.3:30311' })]);

    (AsyncStorage.getItem as jest.Mock).mockResolvedValueOnce(JSON.stringify({ baseUrl: 'http://100.64.0.1:30311' }));
    useConnectionStore.setState({ profiles: [] });
    await useConnectionStore.getState().loadFromStorage();
    expect(useConnectionStore.getState().profiles).toEqual([expect.objectContaining({ name: '100.64.0.1:30311', url: 'http://100.64.0.1:30311' })]);
  });
});
