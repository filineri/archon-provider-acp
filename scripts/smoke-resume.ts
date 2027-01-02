import { mkdtempSync } from 'node:fs';
import { AcpProvider } from '../src/provider';
const cwd = mkdtempSync('/tmp/acp-resume-');
const p = new AcpProvider();
async function t(q: string, id?: string) { let r: any; for await (const c of p.sendQuery(q, cwd, id, { model: 'agy/Gemini Hydrogen (Medium)', abortSignal: AbortSignal.timeout(45000) })) if (c.type === 'result') r = c; return r; }
const a = await t('Remember this word: papavero. Reply only OK.');
console.log(JSON.stringify(a)?.slice(0, 400));
const b = await t('Which word did I ask you to remember? Reply with the word only.', a.sessionId);
console.log(JSON.stringify(b)?.slice(0, 400), 'same session', a.sessionId === b.sessionId);
