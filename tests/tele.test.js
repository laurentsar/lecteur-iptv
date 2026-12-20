/* Télécommande : zones de l'interface Android TV, barre d'onglets, Guide.
   jsdom n'a pas de mise en page : chaque élément porte sa position dans
   data-r="gauche,haut,droite,bas". */
const fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const code = fs.readFileSync(path.join(__dirname, '..', 'www', 'dpad-nav.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'www', 'app.js'), 'utf8');
let ok = 0, ko = 0;
function verifie(nom, obtenu, attendu) {
  if (obtenu === attendu) { console.log('  ✓ ' + nom); ok++; }
  else { console.log('  ✗ ' + nom + ' — obtenu ' + obtenu + ', attendu ' + attendu); ko++; }
}
function page(html, atv) {
  const w = new JSDOM('<!DOCTYPE html><html class="' + (atv ? 'atv' : '') + '"><body>' + html + '</body></html>', { runScripts: 'outside-only', pretendToBeVisual: true }).window;
  Object.defineProperty(w.HTMLElement.prototype, 'offsetParent', { get() { return this.parentNode; } });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    const [l, t, r, b] = (this.dataset.r || '0,0,0,0').split(',').map(Number);
    return { left: l, top: t, right: r, bottom: b, width: r - l, height: b - t };
  };
  w.eval(code);
  return (id, touches) => {
    w.document.getElementById(id).focus();
    touches.split('').forEach(c => w.document.activeElement.dispatchEvent(new w.KeyboardEvent('keydown',
      { key: { B: 'ArrowDown', H: 'ArrowUp', G: 'ArrowLeft', D: 'ArrowRight' }[c], bubbles: true, cancelable: true })));
    return w.document.activeElement.id;
  };
}
const b = (id, cls, r) => `<div id="${id}" class="${cls}" tabindex="0" data-r="${r}">${id}</div>`;

console.log('\n— Barre d\'onglets en bas (téléphone, ancien mode TV) —');
{
  const va = page('<nav id="tabs">' + b('onglet', 'tab active', '0,505,90,537') + '</nav><main>' +
    b('c3', 'carte', '24,425,900,508') + b('c4', 'carte', '24,516,900,599') + '</main>');
  verifie('la chaîne suivante passe avant l\'onglet qui la recouvre', va('c3', 'B'), 'c4');
  const fin = page('<nav id="tabs">' + b('onglet', 'tab active', '0,505,90,537') + '</nav><main>' + b('der', 'carte', '24,380,900,460') + '</main>');
  verifie('en fin de liste, bas mène aux onglets', fin('der', 'B'), 'onglet');
}
console.log('\n— Android TV : menu, bouquets, chaînes —');
{
  const va = page('<nav id="tabs">' + b('t1', 'tab', '6,14,62,56') + b('t2', 'tab active', '6,58,62,100') + '</nav><main><section id="tab-direct">' +
    '<div id="bouquetsTv">' + b('b1', 'bq-tv', '84,16,324,62') + b('b2', 'bq-tv actif', '84,66,324,112') + '</div>' +
    '<div class="toolbar">' + b('im', 'view-btn', '600,16,700,54') + '</div><div id="listeDirect">' +
    b('a', 'carte', '340,66,634,148') + b('c', 'carte', '642,66,936,148') + b('d', 'carte', '340,400,634,480') + '</div></section></main>', true);
  verifie('gauche depuis une chaîne -> bouquet affiché', va('a', 'G'), 'b2');
  verifie('gauche encore -> menu', va('a', 'GG'), 't2');
  verifie('haut/bas restent dans le menu', va('t2', 'BB'), 't2');
  verifie('haut/bas restent dans les bouquets', va('b2', 'BB'), 'b2');
  verifie('droite depuis un bouquet -> dernière chaîne vue', (va('c', 'G'), va('b2', 'D')), 'a');
  verifie('droite au bord : on ne saute pas en diagonale', va('c', 'D'), 'c');
  verifie('droite depuis une rangée seule : pas de saut', va('d', 'D'), 'd');
}
console.log('\n— Guide —');
[false, true].forEach(atv => {
  const ligne = (n, t) => b('ch' + n, 'guide-chan', `92,${t},212,${t + 52}`) + '<div class="guide-timeline">' +
    b('av' + n, 'guide-prog', `80,${t},240,${t + 44}`) + b('now' + n, 'guide-prog now', `240,${t},400,${t + 44}`) + '</div>';
  const va = page('<nav id="tabs">' + b('o', 'tab active', '0,505,90,537') + '</nav><main><div class="guide-grid"><div></div><div></div>' + ligne(1, 100) + ligne(2, 152) + '</div></main>', atv);
  const m = atv ? ' (Android TV)' : '';
  verifie('droite depuis la chaîne -> émission en cours' + m, va('ch1', 'D'), 'now1');
  verifie('gauche depuis l\'émission en cours -> chaîne' + m, va('now1', 'G'), 'ch1');
  verifie('bas garde la même tranche horaire' + m, va('now1', 'B'), 'now2');
  verifie('haut aussi' + m, va('now2', 'H'), 'now1');
});
console.log('\n— OK relâché sur un autre élément que celui enfoncé —');
{
  const w = new JSDOM('<div id="n"></div>', { runScripts: 'outside-only' }).window;
  const i = app.indexOf('  function isSelectKey('), j = app.indexOf('  // Appui long (doigt, souris');
  w.eval('var LONG_PRESS_MS = 500;' + app.slice(i, j) + ';window.makeFocusable = makeFocusable;');
  const n = w.document.getElementById('n'); let court = 0, long = 0;
  n._longPress = () => long++; n.addEventListener('click', () => court++); w.makeFocusable(n);
  const t = k => n.dispatchEvent(new w.KeyboardEvent(k, { key: 'Enter', bubbles: true }));
  t('keyup');
  verifie('relâchement seul : rien', court + '/' + long, '0/0');
  t('keydown'); t('keyup');
  verifie('appui complet : un clic, pas d\'appui long', court + '/' + long, '1/0');
}
console.log(`\n=== ${ok} réussis, ${ko} échoués ===`);
process.exit(ko ? 1 : 0);
