// The calculator vault, run against a tiny fake page: the note is encrypted
// with a key derived from the code, no code or plain note is stored, a failed
// save keeps setup retryable, old installs are converted on first unlock, and
// the calculator itself behaves like a calculator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const APP_SOURCE = fs.readFileSync(new URL('../apps/calculator-app/js/app.js', import.meta.url), 'utf8');

function classList(initial = []) {
  const set = new Set(initial);
  return {
    add: (name) => set.add(name),
    remove: (name) => set.delete(name),
    contains: (name) => set.has(name),
  };
}

function makeEnv(storage = new Map(), failKey = { value: null }) {
  const el = () => ({
    innerText: '', value: '', style: {}, textContent: '', disabled: false,
    classList: classList(['hidden']),
    addEventListener() {}, click() {}, appendChild() {}, blur() {},
    getAttribute() { return null; },
  });
  const els = new Map();
  const document = {
    getElementById: (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); },
    querySelector: () => el(),
    querySelectorAll: () => [],
    createElement: () => el(),
    addEventListener() {},
    hidden: false,
    body: { classList: classList(), appendChild() {} },
  };
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => {
      if (key === failKey.value) throw new Error('QuotaExceededError');
      storage.set(key, String(value));
    },
    removeItem: (key) => storage.delete(key),
  };
  const ctx = {
    document,
    localStorage,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    setTimeout,
    clearTimeout,
    console,
    __VAULT_TEST__: true,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(APP_SOURCE + '\n;globalThis.__calc = calc;', ctx);
  return { calc: ctx.__calc, vault: ctx.__vaultTest, storage, els };
}

function type(calc, value) {
  for (const digit of String(value)) calc.appendNumber(digit);
}

async function setup(calc, code) {
  await calc.handleEquals();       // dismiss "SET CODE"
  type(calc, code);
  await calc.handleEquals();       // enter code
  type(calc, code);
  await calc.handleEquals();       // confirm and store
}

async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

test('setup stores ciphertext, salt and KDF parameters, never the code', async () => {
  const { calc, storage, vault } = makeEnv();
  await setup(calc, '123456');

  assert.equal(calc.isSetupMode, false);

  const meta = JSON.parse(storage.get('vaultCrypto'));
  assert.equal(meta.v, 1);
  assert.equal(meta.kdf, 'PBKDF2-SHA-256');
  assert.equal(meta.iterations, 210000);
  assert.equal(meta.cipher, 'AES-GCM');
  assert.ok(meta.salt.length > 0);

  const cipher = JSON.parse(storage.get('vaultNoteCipher'));
  assert.ok(cipher.iv.length > 0 && cipher.data.length > 0);

  assert.equal(storage.get('vaultCodeHash'), undefined, 'no legacy hash');
  assert.equal(storage.get('vaultPassword'), undefined, 'no plain-text code');
  assert.equal(storage.get('vaultSecretNote'), undefined, 'no plain-text note');

  const dump = [...storage.entries()].map(([key, value]) => `${key}:${value}`).join('|');
  assert.ok(!dump.includes('123456'), 'the code never appears in storage');

  const opened = await vault.unlockVault('123456');
  assert.equal(opened.note, '', 'an empty note still has a verifiable ciphertext');
});

test('the note survives a reload and a wrong code does not open the vault', async () => {
  const storage = new Map();
  const first = makeEnv(storage);
  await setup(first.calc, '654321');

  first.calc.clear();
  type(first.calc, '654321');
  await first.calc.handleEquals();
  assert.equal(first.vault.isOpen(), true);

  first.els.get('vault-note-area').value = 'ملاحظة سرية';
  await first.vault.saveNote();
  assert.ok(storage.get('vaultNoteCipher').length > 0);
  assert.ok(!storage.get('vaultNoteCipher').includes('ملاحظة سرية'), 'the note is not stored in the clear');

  first.vault.lockVault(true);
  assert.equal(first.vault.isOpen(), false);
  assert.equal(first.vault.getNote(), '', 'locking removes the decrypted note from the page');

  const second = makeEnv(storage);
  assert.equal(second.calc.isSetupMode, false, 'a stored vault is not setup mode');

  type(second.calc, '999999');
  await second.calc.handleEquals();
  assert.equal(second.vault.isOpen(), false, 'a wrong code does not open the vault');
  assert.equal(second.calc.currentOperand, '0', 'the failed code is cleared for the next attempt');
  assert.ok(second.storage.get('vaultAttempts'), 'the failed attempt is recorded');

  type(second.calc, '654321');
  await second.calc.handleEquals();
  assert.equal(second.vault.isOpen(), true);
  assert.equal(second.vault.getNote(), 'ملاحظة سرية');
});

test('an old plain-text code and note are converted on first unlock', async () => {
  const storage = new Map([
    ['vaultPassword', '5678'],
    ['vaultSecretNote', 'ملاحظة قديمة'],
  ]);
  const { calc, storage: store, vault } = makeEnv(storage);
  assert.equal(calc.isSetupMode, false, 'the legacy code counts as an existing vault');

  type(calc, '5678');
  await calc.handleEquals();

  assert.equal(vault.isOpen(), true);
  assert.equal(vault.getNote(), 'ملاحظة قديمة');
  assert.equal(store.get('vaultPassword'), undefined, 'the plain code is removed');
  assert.equal(store.get('vaultSecretNote'), undefined, 'the plain note is removed');
  assert.ok(store.get('vaultCrypto'), 'new metadata exists');
  assert.ok(!store.get('vaultNoteCipher').includes('ملاحظة قديمة'), 'the old note is now ciphertext');
});

test('an old hashed 4-digit code still unlocks and is migrated', async () => {
  const hash = await sha256Hex('rashid-vault:1234');
  const storage = new Map([['vaultCodeHash', hash]]);
  const { calc, storage: store, vault } = makeEnv(storage);

  type(calc, '1234');
  await calc.handleEquals();

  assert.equal(vault.isOpen(), true);
  assert.equal(store.get('vaultCodeHash'), undefined, 'the old hash is removed');
  assert.ok(store.get('vaultCrypto'), 'the vault is re-created with PBKDF2 metadata');
});

test('a failed metadata write keeps setup retryable and leaves no orphan cipher', async () => {
  const fail = { value: 'vaultCrypto' };
  const { calc, storage } = makeEnv(new Map(), fail);

  await setup(calc, '123456');

  assert.equal(calc.isSetupMode, true);
  assert.equal(calc.setupStep, 1);
  assert.equal(calc.currentOperand, 'RE-ENTER');
  assert.equal(storage.has('vaultCrypto'), false);
  assert.equal(storage.has('vaultNoteCipher'), false, 'the ciphertext was rolled back');

  fail.value = null;
  await setup(calc, '123456');
  assert.equal(calc.isSetupMode, false);
  assert.ok(storage.get('vaultCrypto'));
  assert.ok(storage.get('vaultNoteCipher'));
});

test('a new code needs at least 6 digits', async () => {
  const { calc, storage } = makeEnv();
  await calc.handleEquals();
  type(calc, '12345');
  await calc.handleEquals();

  assert.equal(calc.isSetupMode, true);
  assert.equal(calc.setupStep, 1);
  assert.equal(calc.currentOperand, 'ENTER CODE');
  assert.equal(storage.has('vaultCrypto'), false);
});

test('the calculator handles zero, decimals, chained operators and division by zero', () => {
  const { calc } = makeEnv();
  type(calc, '0');
  calc.chooseOperation('+');
  type(calc, '5');
  calc.compute();
  assert.equal(calc.currentOperand, '5', '0 + 5 works');

  calc.clear();
  type(calc, '0.1');
  calc.chooseOperation('+');
  type(calc, '0.2');
  calc.compute();
  assert.equal(calc.currentOperand, '0.3', 'floating-point noise is formatted away');

  calc.clear();
  type(calc, '2');
  calc.chooseOperation('+');
  type(calc, '3');
  calc.chooseOperation('*');
  type(calc, '4');
  calc.compute();
  assert.equal(calc.currentOperand, '20', 'chained operations use the intermediate result');

  calc.clear();
  type(calc, '5');
  calc.chooseOperation('/');
  calc.chooseOperation('*');
  type(calc, '3');
  calc.compute();
  assert.equal(calc.currentOperand, '15', 'a second operator replaces the first');

  calc.clear();
  type(calc, '5');
  calc.chooseOperation('/');
  type(calc, '0');
  calc.compute();
  assert.equal(calc.currentOperand, 'Error');
  assert.equal(calc.errorState, true);

  calc.appendNumber('7');
  assert.equal(calc.currentOperand, '7', 'typing after an error starts a new number');

  calc.clear();
  type(calc, '2');
  calc.chooseOperation('+');
  type(calc, '2');
  calc.compute();
  assert.equal(calc.currentOperand, '4');
  calc.appendNumber('9');
  assert.equal(calc.currentOperand, '9', 'typing after equals starts a new number');

  calc.clear();
  type(calc, '.');
  type(calc, '5');
  assert.equal(calc.currentOperand, '0.5', 'a leading decimal becomes 0.x');
});
