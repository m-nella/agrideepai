#!/usr/bin/env node
/* ==========================================================================
   AgriDeepAI — Google sign-in fix for backend/server.js
   --------------------------------------------------------------------------
   Usage (from your project root, the folder that contains backend/):

       node fix-google-signin.js

   Or point it at the file:

       node fix-google-signin.js path/to/backend/server.js

   What it does
   1. Keeps a backup:  <file>.before-google-fix.bak
   2. Replaces ONLY the "Round 1" block of POST /api/auth/google/exchange
      (the part that swaps the PKCE code for a Supabase session).
   3. Runs `node --check` on the result and restores the backup if the
      patched file would not parse.
   4. Touches nothing else in the file.

   If the anchor text is not found, nothing is written and it tells you so.
   ========================================================================== */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const target = process.argv[2] || path.join('backend', 'server.js');

if (!fs.existsSync(target)) {
  console.error(`\n✗ File not found: ${target}`);
  console.error('  Run this from your project root, or pass the path explicitly:');
  console.error('  node fix-google-signin.js path/to/backend/server.js\n');
  process.exit(1);
}

let src = fs.readFileSync(target, 'utf8');

if (src.includes('Exchange the PKCE code straight against')) {
  console.log('\n✓ This file already has the fix. Nothing to do.\n');
  process.exit(0);
}

const START = '    const probe = makeProbeClient(codeVerifier);\n';
const END = '    const gSession = ex.session;\n';

const startAt = src.indexOf(START);
if (startAt === -1) {
  console.error('\n✗ Could not find the Google exchange block to replace.');
  console.error('  Expected this exact line inside POST /api/auth/google/exchange:');
  console.error('      const probe = makeProbeClient(codeVerifier);');
  console.error('  Nothing was changed. Your server.js may already differ from the version I was given.\n');
  process.exit(1);
}
const endAt = src.indexOf(END, startAt);
if (endAt === -1) {
  console.error('\n✗ Found the start of the Google exchange block but not its end.');
  console.error('  Expected: const gSession = ex.session;');
  console.error('  Nothing was changed.\n');
  process.exit(1);
}

const NEW_BLOCK = `    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
      log('[GOOGLE] SUPABASE_URL / SUPABASE_ANON_KEY missing', 'error');
      return res.status(500).json({ error: 'Google sign-in is not configured on the server.' });
    }
    // Exchange the PKCE code straight against Supabase's token endpoint. Doing it through the SDK
    // means the verifier has to be planted in the SDK's private storage under a key whose name
    // changes between supabase-js releases - the usual reason a server-side exchange fails.
    let ex = null;
    let exErrMsg = '';
    try {
      const baseUrl = String(process.env.SUPABASE_URL).replace(/\\/+$/, '');
      const anonKey = process.env.SUPABASE_ANON_KEY;
      const tokenRes = await axios.post(baseUrl + '/auth/v1/token?grant_type=pkce', {
        auth_code: String(code),
        code_verifier: String(codeVerifier).split('/')[0],
      }, {
        headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: 'Bearer ' + anonKey },
        timeout: 20000,
        validateStatus: () => true,
      });
      const body = tokenRes.data || {};
      if (tokenRes.status >= 400 || !body.access_token || !body.user) {
        exErrMsg = 'HTTP ' + tokenRes.status + ' ' + (body.error_description || body.error || body.error_code || body.msg || 'no session returned');
      } else {
        ex = body;
      }
    } catch (netErr) { exErrMsg = netErr.message; }
    if (!ex) {
      log('[GOOGLE] exchange failed: ' + (exErrMsg || 'no session returned'), 'warn');
      return res.status(400).json({ error: 'Google sign-in failed or expired. Please try again.' });
    }
    const gUser = ex.user;
    const gSession = { access_token: ex.access_token, refresh_token: ex.refresh_token };
`;

const patched = src.slice(0, startAt) + NEW_BLOCK + src.slice(endAt + END.length);

if (patched === src) {
  console.log('\n✓ Nothing to change.\n');
  process.exit(0);
}

const backup = target + '.before-google-fix.bak';
fs.writeFileSync(backup, src, 'utf8');
fs.writeFileSync(target, patched, 'utf8');

// Syntax check the patched file. If it does not parse, put the original back.
const check = spawnSync(process.execPath, ['--check', target], { encoding: 'utf8' });
if (check.status !== 0) {
  fs.writeFileSync(target, src, 'utf8');
  console.error('\n✗ The patched file failed the syntax check, so your original was restored untouched.');
  console.error((check.stderr || '').trim());
  console.error(`\n  Backup (same as your original): ${backup}\n`);
  process.exit(1);
}

const removed = src.length - patched.length;
console.log('');
console.log('✓ Google sign-in exchange patched.');
console.log(`  file      : ${target}`);
console.log(`  backup    : ${backup}`);
console.log(`  size      : ${src.length} -> ${patched.length} chars`);
console.log('  syntax    : node --check passed');
console.log('');
console.log('Next: restart the server, then try "Continue with Google".');
console.log('If it still fails, the toast now shows the exact Supabase reason');
console.log('(for example "HTTP 400 invalid_grant") and the server log has a [GOOGLE] line.');
console.log('');
