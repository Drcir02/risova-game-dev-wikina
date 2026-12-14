// Creates the admin password for the site editor and the three Worker secrets (Node 18, no dependencies).
//
//   node tools/set-admin-password.mjs --out <passphrase-file> --secrets-out <secrets-file> [--password <text>] [--words 4]
//
// Without --password it generates a passphrase: 4 random words from a built-in list plus 2 digits (e.g. "amber-river-cloud-stone-47").
// The passphrase goes ONLY to --out. The secrets file gets three lines, NAME=value:
//   ADMIN_PASSWORD_HASH, ADMIN_PASSWORD_SALT, ADMIN_TOKEN_SECRET
// Pipe each value to `wrangler secret put NAME`. Nothing secret is printed to the terminal.
// The hash uses the very same code as the Worker (src/adminCrypto.js): PBKDF2-SHA256, 100000 iterations.

import fs from 'node:fs';
import { randomBytes, randomInt, webcrypto } from 'node:crypto';
import { derivePasswordHash, PBKDF2_ITERATIONS } from '../src/adminCrypto.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto; // Node 18 has no global crypto without a flag

const WORDS = `able acid aged also arch area army atom aunt away axis baby back bake bald band bank barn base bath bead beam bean bear beef bell belt bend bird blue boat body bold bolt bone book boot born bowl brew brick brook brush bulb bull burn cabin cake calm camp candy cane cape card care cart cash cast cave cell chair chalk charm chart chef chess chin chip city clam clay clean clerk cliff climb clock cloth cloud clove coal coast coat cobra coin cola comb cook cool copper coral cork corn couch cove crab craft crane crisp crow crown cube curl daily dairy dance dart dawn deer delta desk dew dial diary dice dime dish dock dome door dove draft dream drift drum duck dune dusk eagle earth easel echo edge elbow elm ember emu engine fable face fair falcon farm fawn feast fern ferry field fig film finch fire fish flag flame flask fleet flint float flock floor flour flute foam fog fold forest fork fort fox frame frost fruit gable game garden gate gear gem ghost gift glade glass globe glove goat gold goose grain grape grass gravy green grove gull gum hall hammer harbor hare harp hat hawk hazel heart hedge hen herb hill hive honey hood hoop horn horse hut ice igloo inch ink iris iron isle ivory ivy jade jam jar jazz jelly jewel juice kayak kelp kettle key kite kiwi knot lace lake lamp lane lark lawn leaf lemon lens lilac lily lime linen lion loaf lock log loom lotus lunar lynx maple marsh mason meadow melon mint mist moat moon moose moss moth mouse mug mule nest net night noble nook north nut oak oar oasis oat ocean olive onion opal orbit otter oval oven owl paint palm pan panda paper park path pea peach pear pearl pebble pen pepper piano pie pine pit plain plum pocket pond pony pool poppy port pot prism pulse puma quail quartz queen quill quilt rabbit radio rain raven reed reef ribbon ridge ring river road robin rock roof root rope rose rudder sage sail salt sand scarf seal seed shade shell shore silk silver sky slate sleet snow soap sock sofa spark spoon spring spruce square stag star steam stone storm straw stream sugar summer sun swan swift table tea thistle thorn tide tiger tile toad torch tower trail tree trout tulip tusk twig umber valley vase velvet vine violet wagon walnut wave wheat whale willow wind wing winter wolf wood wool wren yard yarn yew zebra`.split(/\s+/);

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}
const fail = (msg) => { console.error(msg); process.exit(1); };

const out = arg('out');
const secretsOut = arg('secrets-out');
if (!out || !secretsOut) fail('Usage: node tools/set-admin-password.mjs --out <passphrase-file> --secrets-out <secrets-file> [--password <text>] [--words 4]');
if (out === secretsOut) fail('--out and --secrets-out must be different files.');

let password = arg('password');
if (password !== null) {
  if (password.length < 12 || password.length > 200) fail('--password must be 12 to 200 characters.');
} else {
  const n = Math.max(4, Math.min(8, Number(arg('words')) || 4));
  const picks = Array.from({ length: n }, () => WORDS[randomInt(WORDS.length)]);
  password = `${picks.join('-')}-${String(randomInt(100)).padStart(2, '0')}`;
}

const salt = randomBytes(16).toString('hex');
const hash = await derivePasswordHash(password, salt, PBKDF2_ITERATIONS);
const tokenSecret = randomBytes(32).toString('hex');

fs.writeFileSync(out, `${password}\n`, { mode: 0o600 });
fs.writeFileSync(secretsOut, `ADMIN_PASSWORD_HASH=${hash}\nADMIN_PASSWORD_SALT=${salt}\nADMIN_TOKEN_SECRET=${tokenSecret}\n`, { mode: 0o600 });
console.log(`Wrote the passphrase to ${out} and the three secrets to ${secretsOut}. Nothing secret was printed.`);
console.log('Next: set each secret with wrangler (secret put), then delete the secrets file and keep the passphrase somewhere safe.');
