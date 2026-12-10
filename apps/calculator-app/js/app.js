// Calculator Vault: a working calculator whose equals key also unlocks a
// notes vault. The note is encrypted in the browser with a key derived from
// the user's code (PBKDF2-SHA-256 -> AES-GCM-256). Only the salt, the KDF
// parameters and the ciphertext are stored; the code itself is never stored.
const CRYPTO_KEY = 'vaultCrypto';
const NOTE_CIPHER_KEY = 'vaultNoteCipher';
const NOTE_LEGACY_KEY = 'vaultSecretNote';
const CODE_KEY = 'vaultCodeHash';        // legacy: unsalted SHA-256 hash
const LEGACY_CODE_KEY = 'vaultPassword'; // legacy: plain-text code
const ATTEMPTS_KEY = 'vaultAttempts';
const ITERATIONS = 210000;
const MAX_ATTEMPTS = 5;
const LOCKOUT_BASE_MS = 30000;
const LOCKOUT_MAX_MS = 5 * 60 * 1000;
const AUTO_LOCK_MS = 60 * 1000;
const HIDDEN_LOCK_MS = 30 * 1000;

const webCrypto = globalThis.crypto;
const canEncrypt = !!(webCrypto && webCrypto.subtle && globalThis.TextEncoder &&
    globalThis.TextDecoder && globalThis.btoa && globalThis.atob);

// Node's test runner executes this file in a vm; unref keeps its UI timers
// from holding the test process open. In a browser setTimeout returns a number.
function later(fn, ms) {
    const timer = setTimeout(fn, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
}

function storageGet(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

function storageRemove(key) {
    try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

function bytesToBase64(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

function base64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function readMeta() {
    const raw = storageGet(CRYPTO_KEY);
    if (raw === null) return null;
    try {
        const meta = JSON.parse(raw);
        const valid = meta && meta.v === 1 &&
            meta.kdf === 'PBKDF2-SHA-256' && meta.cipher === 'AES-GCM' &&
            Number.isInteger(meta.iterations) &&
            meta.iterations >= 100000 && meta.iterations <= 1000000 &&
            typeof meta.salt === 'string' && meta.salt.length > 0;
        return valid ? meta : null;
    } catch {
        return null;
    }
}

function readCipher() {
    const raw = storageGet(NOTE_CIPHER_KEY);
    if (raw === null) return null;
    try {
        const cipher = JSON.parse(raw);
        if (!cipher || typeof cipher.iv !== 'string' || typeof cipher.data !== 'string') return null;
        return cipher;
    } catch {
        return null;
    }
}

function hasVault() {
    return storageGet(CRYPTO_KEY) !== null ||
        storageGet(CODE_KEY) !== null ||
        storageGet(LEGACY_CODE_KEY) !== null;
}

function readAttempts() {
    const raw = storageGet(ATTEMPTS_KEY);
    if (!raw) return { count: 0, until: 0 };
    try {
        const value = JSON.parse(raw);
        return {
            count: Number.isInteger(value.count) && value.count > 0 ? value.count : 0,
            until: Number.isFinite(value.until) ? value.until : 0,
        };
    } catch {
        return { count: 0, until: 0 };
    }
}

function lockRemaining() {
    return Math.max(0, readAttempts().until - Date.now());
}

function recordFailure() {
    const previous = readAttempts();
    const count = previous.count + 1;
    let until = previous.until;
    if (count >= MAX_ATTEMPTS) {
        const over = Math.min(count - MAX_ATTEMPTS, 10);
        until = Date.now() + Math.min(LOCKOUT_BASE_MS * Math.pow(2, over), LOCKOUT_MAX_MS);
    }
    try {
        localStorage.setItem(ATTEMPTS_KEY, JSON.stringify({ count, until }));
    } catch {
        // Without storage the cooldown cannot persist; PBKDF2 still slows guessing.
    }
    return { count, until };
}

function recordSuccess() {
    storageRemove(ATTEMPTS_KEY);
}

async function deriveKey(code, salt, iterations) {
    const material = await webCrypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(code),
        'PBKDF2',
        false,
        ['deriveKey']
    );
    return webCrypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
}

async function encryptNote(note, key) {
    const iv = webCrypto.getRandomValues(new Uint8Array(12));
    const data = await webCrypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        new TextEncoder().encode(note)
    );
    return { iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(data)) };
}

async function decryptNote(cipher, key) {
    const plain = await webCrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(cipher.iv) },
        key,
        base64ToBytes(cipher.data)
    );
    return new TextDecoder().decode(plain);
}

// Writes the ciphertext first and the metadata last: a metadata record without
// a readable ciphertext would look like a vault that can never be opened.
async function createVault(code, note) {
    if (!canEncrypt) throw new Error('CRYPTO_UNAVAILABLE');
    const salt = webCrypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(code, salt, ITERATIONS);
    const cipher = await encryptNote(note, key);
    localStorage.setItem(NOTE_CIPHER_KEY, JSON.stringify(cipher));
    try {
        localStorage.setItem(CRYPTO_KEY, JSON.stringify({
            v: 1,
            kdf: 'PBKDF2-SHA-256',
            iterations: ITERATIONS,
            cipher: 'AES-GCM',
            salt: bytesToBase64(salt),
        }));
    } catch (error) {
        storageRemove(NOTE_CIPHER_KEY);
        throw error;
    }
    return key;
}

async function legacyCodeMatches(code) {
    const hash = storageGet(CODE_KEY);
    if (hash) {
        if (!canEncrypt) return false;
        const digest = await webCrypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode('rashid-vault:' + code)
        );
        const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
        return hex === hash;
    }
    const plain = storageGet(LEGACY_CODE_KEY);
    return plain !== null && plain === code;
}

// Returns { key, note }. Throws WRONG_CODE for a bad code, CORRUPT for damaged
// metadata, and CRYPTO_UNAVAILABLE when the browser has no Web Crypto.
async function unlockVault(code) {
    if (!canEncrypt) throw new Error('CRYPTO_UNAVAILABLE');

    if (storageGet(CRYPTO_KEY) !== null) {
        const meta = readMeta();
        const cipher = readCipher();
        if (!meta || !cipher) throw new Error('CORRUPT');
        const key = await deriveKey(code, base64ToBytes(meta.salt), meta.iterations);
        let note;
        try {
            note = await decryptNote(cipher, key);
        } catch {
            throw new Error('WRONG_CODE');
        }
        return { key, note };
    }

    if (!(await legacyCodeMatches(code))) throw new Error('WRONG_CODE');

    // Convert the old install: encrypt the plain note (if any) with the code
    // that just unlocked it, then remove every legacy key. If writing fails the
    // legacy data is left untouched so the user can try again.
    const note = storageGet(NOTE_LEGACY_KEY) || '';
    const key = await createVault(code, note);
    storageRemove(CODE_KEY);
    storageRemove(LEGACY_CODE_KEY);
    storageRemove(NOTE_LEGACY_KEY);
    return { key, note };
}

function formatResult(value) {
    if (!Number.isFinite(value)) return 'Error';
    const normal = Object.is(value, -0) ? 0 : value;
    const abs = Math.abs(normal);
    if (abs !== 0 && (abs >= 1e12 || abs < 1e-9)) {
        return normal.toExponential(6).replace(/(\.\d*?)0+e/, '$1e').replace(/\.e/, 'e');
    }
    return String(Number(normal.toPrecision(12)));
}

class VaultCalculator {
    constructor() {
        this.prevElement = document.getElementById('previous-operand');
        this.currElement = document.getElementById('current-operand');
        this.clear();

        this.isSetupMode = !hasVault();
        this.setupStep = 0;
        this.tempCode = '';
        // True while the code check or the code save is running (both are
        // async): keys pressed meanwhile are ignored, so they cannot change
        // the number that is being checked or computed.
        this.busy = false;

        if (this.isSetupMode) this.showTextDisplay('SET CODE');
    }

    clear() {
        this.currentOperand = '0';
        this.previousOperand = '';
        this.operation = undefined;
        this.isTextMode = false;
        this.justEvaluated = false;
        this.waitingForOperand = false;
        this.errorState = false;
    }

    showTextDisplay(text) {
        this.isTextMode = true;
        this.justEvaluated = false;
        this.waitingForOperand = false;
        this.errorState = false;
        this.currentOperand = text;
        this.updateDisplay();
    }

    delete() {
        if (this.busy) return;
        if (this.isTextMode || this.errorState || this.justEvaluated) {
            this.clear();
            this.updateDisplay();
            return;
        }
        if (this.currentOperand === '0') return;
        this.currentOperand = this.currentOperand.slice(0, -1) || '0';
        this.updateDisplay();
    }

    appendNumber(number) {
        if (this.busy) return;
        if (this.isTextMode || this.errorState || this.justEvaluated) this.clear();

        const value = String(number);
        if (value === '.') {
            if (this.waitingForOperand) {
                this.currentOperand = '0.';
                this.waitingForOperand = false;
            } else if (!this.currentOperand.includes('.')) {
                this.currentOperand += '.';
            }
            this.updateDisplay();
            return;
        }

        if (!/^\d$/.test(value)) return;
        if (this.waitingForOperand) {
            this.currentOperand = value;
            this.waitingForOperand = false;
        } else if (this.currentOperand === '0') {
            this.currentOperand = value;
        } else {
            if (this.currentOperand.replace(/\D/g, '').length >= 15) return;
            this.currentOperand += value;
        }
        this.updateDisplay();
    }

    chooseOperation(operation) {
        if (this.busy || this.isTextMode || this.errorState) return;
        if (!['+', '-', '*', '/'].includes(operation)) return;

        // Pressing a second operator replaces the first instead of being ignored.
        if (this.waitingForOperand && this.operation) {
            this.operation = operation;
            this.updateDisplay();
            return;
        }

        if (this.previousOperand !== '' && !this.waitingForOperand) {
            this.compute();
            if (this.errorState) return;
        }

        this.justEvaluated = false;
        this.operation = operation;
        this.previousOperand = this.currentOperand;
        this.currentOperand = '0';
        this.waitingForOperand = true;
        this.updateDisplay();
    }

    compute() {
        const previous = parseFloat(this.previousOperand);
        const current = parseFloat(this.currentOperand);
        if (!Number.isFinite(previous) || !Number.isFinite(current)) return;

        let result;
        switch (this.operation) {
            case '+': result = previous + current; break;
            case '-': result = previous - current; break;
            case '*': result = previous * current; break;
            case '/':
                if (current === 0) {
                    this.errorState = true;
                    this.currentOperand = 'Error';
                    this.previousOperand = '';
                    this.operation = undefined;
                    this.waitingForOperand = false;
                    this.justEvaluated = false;
                    this.updateDisplay();
                    showNotif('لا يمكن القسمة على صفر');
                    return;
                }
                result = previous / current;
                break;
            default:
                return;
        }

        this.currentOperand = formatResult(result);
        this.previousOperand = '';
        this.operation = undefined;
        this.waitingForOperand = false;
        this.justEvaluated = true;
        this.updateDisplay();
    }

    async handleEquals() {
        if (this.busy) return;
        if (this.isSetupMode) {
            await this.handleSetupProcedure();
            return;
        }
        if (this.isTextMode || this.errorState) return;
        if (this.operation) {
            this.compute();
            return;
        }
        if (this.justEvaluated) return;

        // Codes are 4+ digits for old installs, 6+ for new ones. A shorter
        // number is ordinary calculator input, not an unlock attempt.
        if (!/^\d{4,15}$/.test(this.currentOperand)) return;

        const remaining = lockRemaining();
        if (remaining > 0) {
            showNotif(`محاولات كثيرة — انتظر ${Math.ceil(remaining / 1000)} ثانية`);
            this.clear();
            this.updateDisplay();
            return;
        }

        this.busy = true;
        let unlocked = null;
        try {
            unlocked = await unlockVault(this.currentOperand);
        } catch (error) {
            this.handleUnlockError(error);
        } finally {
            this.busy = false;
        }

        if (!unlocked) return;
        recordSuccess();
        openVault(unlocked);
        this.clear();
        this.updateDisplay();
    }

    handleUnlockError(error) {
        const reason = error && error.message;
        // A failed attempt must not leave the digits on screen: the next code
        // would be appended to them and could never match.
        const resetInput = () => {
            this.clear();
            this.updateDisplay();
        };
        if (reason === 'CRYPTO_UNAVAILABLE') {
            showNotif('هذا المتصفح لا يدعم التشفير الآمن. استخدم متصفحاً حديثاً أو اتصال HTTPS');
            resetInput();
            return;
        }
        if (reason === 'CORRUPT') {
            showNotif('بيانات الخزنة تالفة ولم تُفتح. لم يُمحَ شيء.');
            resetInput();
            return;
        }
        if (reason !== 'WRONG_CODE') {
            showNotif('تعذّر فتح الخزنة، حاول مجدداً');
            resetInput();
            return;
        }

        resetInput();
        const state = recordFailure();
        if (state.until > Date.now()) {
            showNotif(`محاولات كثيرة — انتظر ${Math.ceil((state.until - Date.now()) / 1000)} ثانية`);
        } else if (state.count > 1) {
            showNotif(`رمز غير صحيح (${state.count}/${MAX_ATTEMPTS})`);
        } else {
            showNotif('رمز غير صحيح');
        }
    }

    async handleSetupProcedure() {
        // SET CODE / ENTER CODE / CONFIRM / RE-ENTER are prompts, not codes.
        if (this.isTextMode) {
            if (this.currentOperand === 'SET CODE') {
                this.setupStep = 1;
                this.showTextDisplay('ENTER CODE');
            }
            return;
        }

        const input = this.currentOperand;
        if (this.setupStep <= 1) {
            if (!/^\d{6,15}$/.test(input)) {
                showNotif('الرمز يجب أن يكون 6 أرقام على الأقل');
                this.setupStep = 1;
                this.showTextDisplay('ENTER CODE');
                return;
            }
            this.tempCode = input;
            this.setupStep = 2;
            this.showTextDisplay('CONFIRM');
            return;
        }

        if (input !== this.tempCode) {
            showNotif('الرموز غير متطابقة! حاول مجدداً');
            this.setupStep = 1;
            this.showTextDisplay('RE-ENTER');
            return;
        }

        this.busy = true;
        try {
            const note = storageGet(NOTE_LEGACY_KEY) || '';
            await createVault(input, note);
            storageRemove(NOTE_LEGACY_KEY);
            storageRemove(CODE_KEY);
            storageRemove(LEGACY_CODE_KEY);
        } catch {
            showNotif('تعذّر حفظ الخزنة، تحقق من مساحة التخزين وحاول مجدداً');
            this.setupStep = 1;
            this.showTextDisplay('RE-ENTER');
            return;
        } finally {
            this.busy = false;
        }

        this.isSetupMode = false;
        showNotif('تم ضبط الرمز بنجاح!');
        this.showTextDisplay('SAVED');
        later(() => {
            if (!this.isTextMode) return;
            this.clear();
            this.updateDisplay();
        }, 1600);
    }

    updateDisplay() {
        const symbols = { '+': '+', '-': '−', '*': '×', '/': '÷' };
        this.currElement.innerText = this.currentOperand;
        this.prevElement.innerText = this.operation
            ? `${this.previousOperand} ${symbols[this.operation] || this.operation}`
            : '';
    }
}

// --- INIT ---
const calc = new VaultCalculator();

document.querySelectorAll('[data-number]').forEach((btn) => {
    btn.addEventListener('click', () => calc.appendNumber(btn.getAttribute('data-number')));
});

document.querySelectorAll('[data-operator]').forEach((btn) => {
    btn.addEventListener('click', () => calc.chooseOperation(btn.getAttribute('data-operator')));
});

const equalsBtn = document.getElementById('equals-btn');
if (equalsBtn) equalsBtn.addEventListener('click', () => calc.handleEquals());

const clearBtn = document.querySelector('[data-action="clear"]');
if (clearBtn) clearBtn.addEventListener('click', () => { calc.clear(); calc.updateDisplay(); });

const deleteBtn = document.querySelector('[data-action="delete"]');
if (deleteBtn) deleteBtn.addEventListener('click', () => calc.delete());

// --- VAULT UI ---
const noteArea = document.getElementById('vault-note-area');
const saveNoteBtn = document.getElementById('save-note-btn');
const noteStatus = document.getElementById('note-status');

let vaultKey = null;
let vaultIsOpen = false;
let autoLockTimer = null;
let hiddenAt = 0;

function openVault({ key, note }) {
    vaultKey = key;
    vaultIsOpen = true;
    if (noteArea) noteArea.value = note;
    if (noteStatus) noteStatus.style.opacity = '0';

    const wrapper = document.getElementById('calc-wrapper');
    if (wrapper) {
        wrapper.style.transform = 'scale(0.85) translateY(-60px)';
        wrapper.style.opacity = '0';
        wrapper.classList.add('hidden');
    }
    const vaultUI = document.getElementById('vault-ui');
    if (vaultUI) vaultUI.classList.remove('hidden');
    if (document.body && document.body.classList) document.body.classList.add('vault-open');
    resetAutoLock();
}

function lockVault(silent) {
    if (!vaultIsOpen) return;
    vaultIsOpen = false;
    vaultKey = null;
    if (autoLockTimer) {
        clearTimeout(autoLockTimer);
        autoLockTimer = null;
    }
    if (noteArea) {
        noteArea.value = '';
        if (typeof noteArea.blur === 'function') noteArea.blur();
    }
    if (noteStatus) noteStatus.style.opacity = '0';

    const vaultUI = document.getElementById('vault-ui');
    if (vaultUI) vaultUI.classList.add('hidden');
    if (document.body && document.body.classList) document.body.classList.remove('vault-open');
    const wrapper = document.getElementById('calc-wrapper');
    if (wrapper) {
        wrapper.classList.remove('hidden');
        wrapper.style.transform = 'scale(1) translateY(0)';
        wrapper.style.opacity = '1';
    }
    if (!silent) showNotif('تم قفل الخزنة');
}

function resetAutoLock() {
    if (autoLockTimer) clearTimeout(autoLockTimer);
    autoLockTimer = null;
    if (!vaultIsOpen) return;
    autoLockTimer = later(() => {
        if (vaultIsOpen) lockVault(true);
    }, AUTO_LOCK_MS);
}

const lockVaultBtn = document.getElementById('lock-vault');
if (lockVaultBtn) lockVaultBtn.addEventListener('click', () => lockVault());

async function saveNote() {
    if (!vaultIsOpen || !vaultKey || !noteArea) return;
    if (saveNoteBtn) saveNoteBtn.disabled = true;
    try {
        const cipher = await encryptNote(noteArea.value, vaultKey);
        localStorage.setItem(NOTE_CIPHER_KEY, JSON.stringify(cipher));
        if (noteStatus) {
            noteStatus.textContent = 'تم الحفظ ✓';
            noteStatus.style.color = 'var(--green)';
            noteStatus.style.opacity = '1';
        }
        later(() => { if (noteStatus) noteStatus.style.opacity = '0'; }, 2000);
    } catch {
        if (noteStatus) {
            noteStatus.textContent = 'تعذّر الحفظ';
            noteStatus.style.color = 'var(--red)';
            noteStatus.style.opacity = '1';
        }
        showNotif('تعذّر حفظ الملاحظة، حاول مجدداً');
    } finally {
        if (saveNoteBtn) saveNoteBtn.disabled = false;
    }
}

if (saveNoteBtn) saveNoteBtn.addEventListener('click', () => { saveNote(); });

// --- NOTIFICATION ---
let notifTimer = null;

function showNotif(message) {
    const element = document.getElementById('notif');
    if (!element) return;
    element.innerText = message;
    element.classList.remove('hidden');
    if (notifTimer) clearTimeout(notifTimer);
    notifTimer = later(() => {
        element.classList.add('hidden');
        notifTimer = null;
    }, 3200);
}

// --- KEYBOARD ---
document.addEventListener('keydown', (event) => {
    const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
    if (vaultIsOpen || event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key >= '0' && event.key <= '9') {
        event.preventDefault();
        calc.appendNumber(event.key);
    } else if (event.key === '.') {
        event.preventDefault();
        calc.appendNumber('.');
    } else if (['+', '-', '*', '/'].includes(event.key)) {
        event.preventDefault();
        calc.chooseOperation(event.key);
    } else if (event.key === 'Enter' || event.key === '=') {
        event.preventDefault();
        calc.handleEquals();
    } else if (event.key === 'Backspace') {
        event.preventDefault();
        calc.delete();
    }
});

// Keep the vault awake while it is being used, lock it when the tab is hidden
// for a while, and never leave the decrypted note in memory after page hide.
['pointerdown', 'keydown', 'input'].forEach((type) => {
    document.addEventListener(type, () => { if (vaultIsOpen) resetAutoLock(); }, true);
});

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        hiddenAt = Date.now();
        return;
    }
    if (vaultIsOpen && hiddenAt && Date.now() - hiddenAt >= HIDDEN_LOCK_MS) lockVault(true);
    hiddenAt = 0;
});

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => { if (vaultIsOpen) lockVault(true); });
}

// --- ONBOARDING ---
function dismissOnboarding() {
    const overlay = document.getElementById('onboarding');
    if (overlay) overlay.classList.add('hidden');
    try { localStorage.setItem('onboardingDone', 'true'); } catch { /* ignore */ }
}

if (storageGet('onboardingDone')) {
    const overlay = document.getElementById('onboarding');
    if (overlay) overlay.classList.add('hidden');
}

// Exposed only when the test harness asks for it.
if (globalThis.__VAULT_TEST__) {
    globalThis.__vaultTest = {
        createVault,
        unlockVault,
        encryptNote,
        decryptNote,
        readMeta,
        readCipher,
        saveNote,
        lockVault,
        isOpen: () => vaultIsOpen,
        getNote: () => (noteArea ? noteArea.value : ''),
        getAttempts: readAttempts,
    };
}
