export interface Switch { id: string; label: string; type: 'merge' | 'feature'; needs: string[]; locked: boolean }
declare const manifest: Switch[];
export default manifest;
export const browser: string | null;
export const timeouts: Record<string, number>;
/** Where this app throws away pages it drew earlier, if it keeps any. */
export const refresh: string | null;
