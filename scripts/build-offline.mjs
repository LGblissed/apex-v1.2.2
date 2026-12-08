import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFinancialReplay } from '../adapters/financial-window.js';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const asset = path => readFile(join(root,path),'utf8');
const json = value => JSON.stringify(value).replaceAll('<','\\u003c');
const dataUrl = (s,t) => `data:${t};base64,${Buffer.from(s).toString('base64')}`;
const [output, privateCase] = process.argv.slice(2);
if (!output) throw new Error('Usage: node scripts/build-offline.mjs OUTPUT.html [PRIVATE_CASE.json]');
function once(s,k,v) {if(s.split(k).length!==2) throw new Error('Missing or duplicate marker: '+k); return s.replace(k,()=>v);}
const [markup,css,theme,fc,pc]=await Promise.all(['index.html','styles.css','theme.js','samples/fills.csv','samples/prices.csv'].map(asset));
const samples={fills:fc,prices:pc}; const deps=new Map();
async function module(path) {
  if(deps.has(path))return;
  const children=[];
  let source=(await asset(path)).replace(/^(import .+? from )(['"])(\.[^'"\n]+)\2/gm,(_,p,q,s)=>{
    const child=posix.normalize(posix.join(posix.dirname(path),s)); if(child.startsWith('../'))throw new Error('Invalid import'); children.push(child); return `${p}${q}@markout/${child}${q}`;
  });
  if(path==='app.js')for(const n of Object.keys(samples))source=once(source,`'./samples/${n}.csv'`,`document.getElementById('offline-${n}').href`);
  deps.set(path,dataUrl(source,'text/javascript')); for(const child of children)await module(child);
}
await module('app.js');
let html=once(markup,'<link rel="stylesheet" href="./styles.css">',`<style>${css}</style>`);
html=once(html,'<script src="./theme.js"></script>',`<script>${theme}</script>`);
for(const mode of ['light','dark']) {
  const path=`assets/ax-${mode}.png`;
  html=once(html,`src="./${path}"`,`src="${dataUrl(await readFile(join(root,path)),'image/png')}"`);
}
html=once(html,'<a class="brand" href="./"','<a class="brand" href="#workspace"');
if(privateCase) {
  const input=JSON.parse(await readFile(privateCase,'utf8')); analyzeFinancialReplay(input);
  html=once(html,'<script type="application/json" id="embedded-case"></script>',`<script type="application/json" id="embedded-case">${json(input)}</script>`);
  const main = '<main class="shell" id="workspace" tabindex="-1">';
  html=once(html,main,`${main}<p style="padding:12px;border:2px solid #a13d37;font-weight:bold">PRIVATE REHEARSAL — contains raw historical case data. Do not distribute.</p>`);
}
html=once(html,'<script type="module" src="./app.js"></script>',`<script type="importmap">${json({imports:Object.fromEntries([...deps].map(([p,s])=>['@markout/'+p,s]))})}</script><script type="module">import '@markout/app.js';</script>`);
for(const [n,csv] of Object.entries(samples))html=once(html,`href="./samples/${n}.csv" download`,`id="offline-${n}" href="${dataUrl(csv,'text/csv;charset=utf-8')}" download="${n}.csv"`);
await writeFile(output,html);console.log(`Built ${output}; ${deps.size} modules; ${privateCase?'PRIVATE historical':'generated public'} case.`);
