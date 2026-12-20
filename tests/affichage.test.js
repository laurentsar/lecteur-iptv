/* Appareil reconnu par Options.appareil (www/options.js). */
const fs = require('fs'), vm = require('vm');
const bac = { document: {}, Store: {}, localStorage: {} }; bac.window = bac;
vm.runInNewContext(fs.readFileSync(__dirname + '/../www/options.js', 'utf8'), bac);
const f = (userAgent, l, h, tv, maxTouchPoints) => bac.Options.appareil({ userAgent, maxTouchPoints: maxTouchPoints || 5 }, { width: l, height: h }, !!tv);
let ko = 0, ok = 0;
function est(nom, a, b) { if (a === b) { ok++; console.log('  ✓ ' + nom); } else { ko++; console.log('  ✗ ' + nom + ' : ' + a + ' au lieu de ' + b); } }
est('Quest 3, APK', f('Mozilla/5.0 (Linux; Android 14; Quest 3 Build/UP1A; wv) AppleWebKit/537.36 Chrome/138 Mobile', 1280, 720), 'casque');
est('navigateur du Quest', f('Mozilla/5.0 (X11; Linux x86_64; Quest 3) AppleWebKit/537.36 OculusBrowser/40 Chrome/138 VR Safari', 1280, 720), 'casque');
est('tablette Android, portrait', f('Mozilla/5.0 (Linux; Android 15; SM-X210) Chrome/138', 800, 1280), 'tablette');
est('iPad', f('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', 820, 1180), 'tablette');
est('Mac', f('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', 1440, 900, false, -1), 'telephone');
est('téléphone couché', f('Mozilla/5.0 (Linux; Android 13; 2201117TY) Chrome/138 Mobile', 873, 393), 'telephone');
est('Android TV', f('Mozilla/5.0 (Linux; Android 10; Freebox Player POP) Chrome/159', 960, 540, true), 'tv');
est('clé Fire TV, APK', f('Mozilla/5.0 (Linux; Android 11; AFTKM Build/RS8) Chrome/138', 960, 540, true), 'tv');
est('TV Samsung', f('Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36 TV Safari', 1920, 1080), 'tv');
est('PC Windows tactile', f('Mozilla/5.0 (Windows NT 10.0) Chrome/138', 1920, 1080), 'telephone');
console.log(`\n=== ${ok} réussis, ${ko} échoués ===`);
process.exit(ko ? 1 : 0);
