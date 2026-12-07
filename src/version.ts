declare const __VERSION__: string

export function cliVersion(): string {
  return typeof __VERSION__ === 'undefined' ? '0.0.0-dev' : __VERSION__
}
