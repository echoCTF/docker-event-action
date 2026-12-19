const fs = require('fs');
const path = require('path');

// Written at image build time by autoregister.yml, relative to the container root
const SPEC_FILE = 'usr/local/lib/.masks.json';

const bytes = s => Buffer.from(s, 'utf8');
const b64 = s => bytes(s).toString('base64');

// Same output as the mask expressions of autoregister.yml
function mask(spec, code) {
  const form = spec.form || 'ETSCTF_%s';
  const fill = c => form.split('%s').join(c);
  const p = fill(code);
  switch (spec.mask) {
    case 'b64': return 'b64:' + b64(p);
    case '2b64': return '2b64:' + b64(b64(p));
    case 'hex': return 'hex:' + bytes(p).toString('hex');
    case 'dec': return 'dec:' + Array.from(bytes(p)).join(',');
    case 'bin': return 'bin:' + Array.from(bytes(p)).map(b => b.toString(2).padStart(8, '0')).join('');
    case 'rev': return 'rev:' + Array.from(p).reverse().join('');
    case 'sub': {
      const from = Array.from(spec.src || '');
      const to = Array.from(spec.dst || '');
      const map = new Map(from.slice(0, Math.min(from.length, to.length)).map((c, i) => [c, to[i]]));
      return fill(Array.from(code).map(c => map.has(c) ? map.get(c) : c).join(''));
    }
    case 'xor': {
      const key = bytes(spec.key || 'k');
      return 'xor:' + Array.from(bytes(p)).map((b, i) => (b ^ key[i % key.length]).toString(16).padStart(2, '0')).join('');
    }
    case 'explode': return Array.from(p).join('\n');
    case 'pad': {
      const pad = spec.pad || '|';
      return Array.from(p).join(pad) + pad;
    }
    default: return p;
  }
}

// Reads the mask spec of a container and removes it from the container
function loadMasks(containerRoot) {
  const file = path.join(containerRoot, SPEC_FILE);
  if (!fs.existsSync(file)) return [];
  let specs = [];
  try { specs = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { specs = []; }
  try { fs.unlinkSync(file); } catch (err) { /* ignore */ }
  return Array.isArray(specs) ? specs : [];
}

// Replaces the masked form of src with the masked form of dest. Returns true when the file changed
function applyMaskedReplace(filePath, specs, src, dest) {
  if (!fs.existsSync(filePath)) return false;
  const data = fs.readFileSync(filePath, 'utf8');
  for (const spec of specs) {
    const from = mask(spec, src);
    if (data.includes(from)) {
      fs.writeFileSync(filePath, data.split(from).join(mask(spec, dest)));
      return true;
    }
  }
  return false;
}

module.exports = { mask, loadMasks, applyMaskedReplace };
