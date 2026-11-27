import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';

console.log('[PRELOAD] Preload script is initializing...');

type Listener = (...args: any[]) => void;
type Wrapper = (event: IpcRendererEvent, ...args: any[]) => void;

/**
 * `on` registers a wrapper (it strips the IPC event), so `off` must remove that
 * same wrapper, not the caller's function, or listeners leak on every re-subscribe.
 */
const wrappers = new Map<string, Map<Listener, Wrapper>>();

contextBridge.exposeInMainWorld('electron', {
  invoke: (channel: string, ...args: any[]) => {
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (channel: string, func: Listener) => {
    let byFunc = wrappers.get(channel);
    if (!byFunc) wrappers.set(channel, (byFunc = new Map()));
    if (byFunc.has(func)) return;
    const wrapper: Wrapper = (_event, ...args) => func(...args);
    byFunc.set(func, wrapper);
    ipcRenderer.on(channel, wrapper);
  },
  off: (channel: string, func: Listener) => {
    const wrapper = wrappers.get(channel)?.get(func);
    if (!wrapper) return;
    ipcRenderer.removeListener(channel, wrapper);
    wrappers.get(channel)!.delete(func);
  },
  send: (channel: string, ...args: any[]) => ipcRenderer.send(channel, ...args),
});
