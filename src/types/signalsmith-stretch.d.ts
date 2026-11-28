// Minimal typing for the untyped signalsmith-stretch package (used only in src/audio/keyLock.ts).
declare module 'signalsmith-stretch' {
  const SignalsmithStretch: (ctx: BaseAudioContext, options?: AudioWorkletNodeOptions) => Promise<AudioWorkletNode & Record<string, any>>;
  export default SignalsmithStretch;
}
