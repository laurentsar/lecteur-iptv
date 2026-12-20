/* Clavier à l'écran (www/clavier-ecran.js), ouvert par OK dans un champ
   texte atteint à la flèche (www/dpad-nav.js). */
const fs = require('fs');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const WWW = require('path').join(__dirname, '..', 'www');

let ok = 0, ko = 0;
function verifie(nom, cond, detail) {
  if (cond) { console.log('  ✓ ' + nom); ok++; }
  else { console.log('  ✗ ' + nom + (detail ? ' — ' + detail : '')); ko++; }
}

const dom = new JSDOM('<label>URL de la playlist <input id="url" type="text" placeholder="https://…"></label>' +
  '<input id="mdp" type="password"><button id="autre">Autre</button>', { runScripts: 'outside-only' });
const w = dom.window, doc = w.document;
['clavier-ecran.js', 'dpad-nav.js'].forEach(f =>
  vm.runInContext(fs.readFileSync(WWW + '/' + f, 'utf8'), dom.getInternalVMContext(), { filename: f }));

const url = doc.getElementById('url');
function ok_(cible) {
  const e = new w.KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
  (cible || doc.activeElement).dispatchEvent(e);
  return e;
}
function appuie(label) {
  const b = Array.from(doc.querySelectorAll('#clavierEcran .clav-touche')).find(x => x.textContent === label);
  if (!b) throw new Error('touche absente : ' + label);
  b.click();
}
const apercu = () => doc.querySelector('#clavierEcran .clav-apercu').textContent;

(async () => {
console.log('\n— OK sur un champ atteint à la flèche ouvre le clavier à l\'écran —');
w.DpadNav.focusSansClavier(url);
const ev = ok_();
verifie('clavier ouvert', !!doc.getElementById('clavierEcran'));
verifie('OK retenu (pas de clavier système en plus)', ev.defaultPrevented);
verifie('focus sur une touche du clavier', doc.activeElement.classList.contains('clav-touche'));
verifie('titre = libellé du champ', doc.querySelector('.clav-titre').textContent.indexOf('URL de la playlist') === 0);

console.log('\n— Saisie —');
appuie('http://'); appuie('a'); appuie('⇧ Maj'); appuie('B'); appuie('⌫'); appuie('C'); appuie(':8080');
verifie('aperçu à jour', apercu() === 'http://aC:8080', apercu());
let entrees = 0;
url.addEventListener('input', () => entrees++);
appuie('✔ Valider');
verifie('valeur écrite dans le champ', url.value === 'http://aC:8080', url.value);
verifie('évènement input envoyé', entrees === 1);
verifie('clavier fermé', !doc.getElementById('clavierEcran'));
verifie('focus rendu au champ, sans clavier système', doc.activeElement === url && url.getAttribute('inputmode') === 'none');

console.log('\n— Annuler / Retour —');
ok_();
appuie('Tout effacer'); appuie('x');
appuie('✖ Annuler');
verifie('Annuler ne touche pas au champ', url.value === 'http://aC:8080');
ok_();
w.ClavierEcran.fermer(false);
verifie('fermeture (touche Retour) sans modifier', !doc.getElementById('clavierEcran') && url.value === 'http://aC:8080');

console.log('\n— Mot de passe masqué —');
const mdp = doc.getElementById('mdp');
w.DpadNav.focusSansClavier(mdp);
ok_();
appuie('a'); appuie('z');
verifie('aperçu masqué', apercu() === '••', apercu());
appuie('👁');
verifie('👁 affiche le texte', apercu() === 'az', apercu());
appuie('✔ Valider');
verifie('mot de passe écrit', mdp.value === 'az');

console.log('\n— Clavier de l\'appareil —');
w.DpadNav.focusSansClavier(url);
ok_();
appuie('⌨️ Clavier de l\'appareil');
verifie('clavier à l\'écran fermé', !doc.getElementById('clavierEcran'));
verifie('champ prêt pour le clavier système', url.hasAttribute('data-clav-natif') && !url.hasAttribute('inputmode'));

await new Promise(r => setTimeout(r, 100));   // refocus du clavier système

console.log('\n— Champ ouvert par le programme (fenêtre d\'import) : clavier à l\'écran aussi —');
doc.getElementById('autre').focus();
url.focus();
ok_();
verifie('clavier ouvert', !!doc.getElementById('clavierEcran'));
w.ClavierEcran.fermer(false);

console.log('\n— Champ touché du doigt : pas de clavier à l\'écran —');
doc.getElementById('autre').focus();
url.focus();
const souris = new w.Event('pointerdown', { bubbles: true });
souris.pointerType = 'mouse';
url.dispatchEvent(souris);
ok_();
verifie('« clic » de souris venu du bouton OK : clavier ouvert quand même', !!doc.getElementById('clavierEcran'));
w.ClavierEcran.fermer(false);
const doigt = new w.Event('pointerdown', { bubbles: true });
doigt.pointerType = 'touch';
url.dispatchEvent(doigt);
ok_();
verifie('rien ne s\'ouvre', !doc.getElementById('clavierEcran'));

console.log('\n— OK que la page ne voit pas en keydown (Fire TV) —');
doc.getElementById('autre').focus();
w.DpadNav.focusSansClavier(url);
w.dispatchEvent(new w.Event('tvok'));
verifie('évènement natif tvok -> clavier ouvert', !!doc.getElementById('clavierEcran'));
const touche1 = doc.activeElement;
w.dispatchEvent(new w.Event('tvok'));
verifie('second tvok : rien ne bouge', doc.activeElement === touche1 && doc.querySelectorAll('#clavierEcran').length === 1);
w.ClavierEcran.fermer(false);
url.dispatchEvent(new w.KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
verifie('relâchement de OK seul -> clavier ouvert', !!doc.getElementById('clavierEcran'));
w.ClavierEcran.fermer(false);
url.dispatchEvent(new w.KeyboardEvent('keydown', { keyCode: 23, bubbles: true, cancelable: true }));
verifie('keydown DPAD_CENTER (23) -> clavier ouvert', !!doc.getElementById('clavierEcran'));
w.ClavierEcran.fermer(false);

console.log('\n— Bouton ⌨️ à côté des champs, dès qu\'on pilote aux flèches —');
doc.getElementById('autre').focus();
doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
verifie('page marquée « télécommande »', doc.documentElement.classList.contains('telecommande'));
const bouton = url.parentNode.querySelector('.clav-ouvrir');
verifie('bouton ⌨️ ajouté à côté du champ', !!bouton && url.parentNode.classList.contains('clav-champ'));
verifie('un seul bouton par champ', (doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })),
  doc.querySelectorAll('.clav-ouvrir').length === 2), doc.querySelectorAll('.clav-ouvrir').length);
bouton.click();
verifie('⌨️ ouvre le clavier pour ce champ', !!doc.getElementById('clavierEcran'));
appuie('Tout effacer'); appuie('1'); appuie('✔ Valider');
verifie('valeur écrite', url.value === '1', url.value);

console.log('\n— Texte reçu de la télécommande du téléphone —');
{
  w.DpadNav.focusSansClavier(url);
  url.value = '';
  w.dispatchEvent(new w.CustomEvent('tvtexte', { detail: 'http://srv' }));
  verifie('écrit dans le champ sélectionné', url.value === 'http://srv', url.value);
  ok_();
  w.dispatchEvent(new w.CustomEvent('tvtexte', { detail: ':8080' }));
  appuie('✔ Valider');
  verifie('ajouté au clavier à l\'écran ouvert', url.value === 'http://srv:8080', url.value);
}

console.log('\n— Fenêtre de confirmation : le focus y entre et y reste —');
{
  // jsdom ne fait pas de mise en page : tout élément « visible », 10×10.
  Object.defineProperty(w.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return doc.body; } });
  w.HTMLElement.prototype.getBoundingClientRect = function () { return { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }; };
  const derriere = doc.getElementById('autre');
  derriere.focus();
  const modale = doc.createElement('div');
  modale.className = 'version-picker';
  modale.style.display = 'none';
  modale.innerHTML = '<button id="annuler">Annuler</button><button id="confirmer">Confirmer</button>';
  doc.body.appendChild(modale);
  await new Promise(r => setTimeout(r, 10));
  verifie('fenêtre cachée : focus inchangé', doc.activeElement === derriere);
  modale.style.display = 'flex';
  // Attend la condition (500 ms au plus) : 10 ms fixes échouaient sur une machine chargée.
  for (let i = 0; i < 50 && !modale.contains(doc.activeElement); i++) await new Promise(r => setTimeout(r, 10));
  verifie('fenêtre affichée : focus dedans', modale.contains(doc.activeElement), doc.activeElement && doc.activeElement.id);
  derriere.focus();
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  verifie('focus resté derrière : une flèche le ramène dans la fenêtre', modale.contains(doc.activeElement));
  for (const k of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp']) {
    doc.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
    if (!modale.contains(doc.activeElement)) break;
  }
  verifie('les flèches ne sortent pas de la fenêtre', modale.contains(doc.activeElement));
  modale.remove();
}

console.log(`\n=== ${ok} réussis, ${ko} échoués ===`);
process.exit(ko ? 1 : 0);
})();
