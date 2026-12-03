// Item options and their prices. Shared by the kiosk (browser) and the server (api/_menu.js),
// so the server can recalculate every price and never trusts totals sent from a kiosk.
const opt=(name,price=0,def=false,img)=>Object.assign(def?{name,price:0,def:true}:{name,price},img?{img}:{});
// What the customer changed, in the restaurant's terms: removed defaults ("No Wild Rice") and added choices.
// Used for the cart, the order record and staff, identically on the kiosk and the server.
function describeMods(groups,keys){const picked=new Set(keys),out=[];groups.forEach((g,gi)=>{const hasDef=g.options.some(o=>o.def),single=(g.max||1)<=1;g.options.forEach((o,oi)=>{const on=picked.has(gi+':'+oi);if(o.def&&!on){if(!single)out.push('No '+o.name)}else if(on&&!o.def)out.push((hasDef&&!single?'Add ':'')+o.name)})});return out.join(' · ')||'Standard'}
const TAX_RATE=0.08625,ASAP_FEE=4.99;
// Kiosk price = restaurant base price + markup on entrées only. Sides, drinks and modifiers are unchanged.
// The server sends the configured markup in /api/config (pricing.entree_markup) and is the source of truth.
let ENTREE_MARKUP=2,SERVICE_PCT=0.10;
// Service fee (shown in "Taxes & Fees"): whichever is greater, ENTREE_MARKUP per entrée or SERVICE_PCT of the subtotal.
function serviceFeeCents(entreeFeeCents,subtotalCents){return Math.max(entreeFeeCents,Math.round(subtotalCents*SERVICE_PCT))}
const NON_ENTREE_CATS=/^(naan & breads|rice|soup|lassi & drinks|desserts|sides|drinks)$/i;
// Item rows: [name, basePrice, desc, category, img?, meta?]; meta {k: kind, g: groups, id} comes from webhook menus.
function itemKind(i,j){const x=R[i].items[j];return x[5]&&x[5].k||(NON_ENTREE_CATS.test(x[3])?(/drink|lassi/i.test(x[3])?'drink':'side'):'entree')}
// Item prices on the kiosk are exactly the restaurant's prices. The service fee (ENTREE_MARKUP per entrée)
// is shown with sales tax as "Taxes & Fees" instead of being added to item prices.
function kioskPrice(i,j){return R[i].items[j][1]}
function entreeFee(i,j){return itemKind(i,j)==='entree'?ENTREE_MARKUP:0}
function getGroups(i,j){let x=R[i].items[j],c=x[3],g=[];
if(x[5]&&x[5].g)return x[5].g.map(z=>({name:z.name,required:!!z.required,min:z.min??(z.required?1:0),multi:(z.max||1)>1,max:z.max||1,options:z.options.map(o=>opt(o.name,o.price,!!o.d,o.i))}));
if(i===0){if(['Chicken dishes','Vegetarian dishes','Goat dishes','Lamb dishes','Biryani','Dal','Indo Chinese'].includes(c))g.push({name:'Spice level',required:true,options:['Mild','Medium','Hot'].map(x=>opt(x))});if(['Chicken dishes','Vegetarian dishes','Goat dishes','Lamb dishes','Dal'].includes(c))g.push({name:'Complete your meal',multi:true,options:[opt('White Basmati Rice',3.84),opt('Garlic Naan',4.39),opt('Mango Lassi',5.49)]});}
if(i===1){if(c==='Custom')g.push({name:'Choose a base',required:true,options:['Kale','Romaine','Warm rice','Mixed greens'].map(x=>opt(x))},{name:'Choose a protein',required:true,options:[opt('No protein'),opt('Roasted chicken',3.50),opt('Tofu',2.50),opt('Salmon',5)]});g.push({name:'Dressing',required:true,options:['As served','On the side','No dressing'].map(x=>opt(x))},{name:'Extras',multi:true,options:[opt('Avocado',2.25),opt('Extra chicken',3.50),opt('Extra dressing',.75)]});}
if(i===2){if(['Build your own','Pokerritos','Signature bowls'].includes(c)){g.push({name:'Choose protein',required:true,options:(x[0].toLowerCase().includes('veggie')?['Tofu']:['Ahi tuna','Salmon','Tofu']).map(x=>opt(x))});if(c!=='Signature bowls'){g.push({name:'Choose base',required:true,options:['White rice','Brown rice','Mixed greens'].map(x=>opt(x))},{name:'Sauce',required:true,options:['Oke House','Spicy mayo','Sesame soy','No sauce'].map(x=>opt(x))},{name:'Add toppings',multi:true,options:['Cucumber','Edamame','Scallions','Sesame'].map(x=>opt(x)).concat([opt('Extra avocado',1.50),opt('Extra protein',4.00)])});}}if(c==='Drinks')g.push({name:'Choose a drink',required:true,options:['Water','Hawaiian Sun','Soft drink'].map(x=>opt(x))});}
return g}

/* ---- Opening hours (shared by kiosk and server) ----
   Weekly hours are stored as {mo:[[open,close],...], tu:..., ...} in minutes after midnight (close may pass 24h).
   parseHours() reads common formats: "Mon - Thu 10:00am - 9:00pm", "Mo-Fr 11:00-21:00; Sa,Su 12:00-20:00",
   "Monday: 10:00 AM – 9:00 PM", "Daily 11am-10pm", "24/7". */
const HDAYS=['mo','tu','we','th','fr','sa','su'];
function parseHours(text){
  if(!text)return null;const t=String(text).replace(/[–—]/g,'-').replace(/\b(mon|tue|wed|thu|fri|sat|sun)([a-z]*\.?)\s*(?:&|\band\b)\s*(?=(mon|tue|wed|thu|fri|sat|sun))/gi,'$1$2, ').replace(/ | /g,' ').replace(/\s+/g,' ').trim();
  if(/24\/7|open 24 hours/i.test(t)){const w={};HDAYS.forEach(d=>w[d]=[[0,1440]]);return w}
  const dayIx=s=>{const k=String(s).toLowerCase().slice(0,2);const m={mo:0,tu:1,we:2,th:3,fr:4,sa:5,su:6};return k in m?m[k]:-1};
  const tm=s=>{const m=String(s).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/i);if(!m)return null;let h=+m[1],mi=+(m[2]||0);const ap=(m[3]||'').toLowerCase();if(ap.startsWith('p')&&h<12)h+=12;if(ap.startsWith('a')&&h===12)h=0;if(h>24||mi>59)return null;return h*60+mi};
  const DAY='(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|mo|tu|we|th|fr|sa|su)';
  const TIME='(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a|p)?)';
  const re=new RegExp('((?:'+DAY+'(?:\\s*(?:-|to|through)\\s*'+DAY+')?\\s*,?\\s*)+|daily|every ?day)\\s*:?\\s*'+TIME+'\\s*(?:-|to)\\s*'+TIME,'gi');
  const w={};let m,any=false;
  while((m=re.exec(t))){const days=new Set();const spec=m[1].toLowerCase();
    if(/daily|every ?day/.test(spec))HDAYS.forEach((_,i)=>days.add(i));
    else for(const part of spec.split(/,/)){const r=part.match(new RegExp(DAY+'(?:\\s*(?:-|to|through)\\s*'+DAY+')?','i'));if(!r)continue;const a=dayIx(r[1]),b=r[2]?dayIx(r[2]):a;if(a<0||b<0)continue;for(let i=a;;i=(i+1)%7){days.add(i);if(i===b)break}}
    let o=tm(m[m.length-2]),c=tm(m[m.length-1]);if(o==null||c==null)continue;
    // "10:00 - 9:00" without am/pm: treat the close as pm when it would otherwise be before opening
    if(c<=o&&!/am|pm|a|p/i.test(m[m.length-1])&&c+720>o)c+=720;if(c<=o)c+=1440;
    days.forEach(i=>{(w[HDAYS[i]]=w[HDAYS[i]]||[]).push([o,c])});any=true}
  return any?w:null}
/* Open-now status in the location's time zone. Orders stop `leadMin` minutes before closing. */
function openStatus(hours,nowMs,tz,leadMin=30){
  if(!hours||typeof hours!=='object'||!Object.keys(hours).length)return {known:false,open:true};
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:tz||undefined,weekday:'short',hour:'numeric',minute:'numeric',hourCycle:'h23'}).formatToParts(new Date(nowMs));
  const g=k=>parts.find(p=>p.type===k)?.value;const wd=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].indexOf(g('weekday'));const mins=(+g('hour')%24)*60+(+g('minute'));
  const ranges=i=>hours[HDAYS[(i+7)%7]]||[];
  // open today, or still open from yesterday's late session
  for(const [o,c] of ranges(wd))if(mins>=o&&mins<c-leadMin)return {known:true,open:true,closesIn:c-mins};
  for(const [o,c] of ranges(wd-1))if(c>1440&&mins<c-1440-leadMin)return {known:true,open:true,closesIn:c-1440-mins};
  // next opening
  for(let d=0;d<8;d++){const day=(wd+d)%7;for(const [o] of ranges(day).slice().sort((a,b)=>a[0]-b[0])){if(d===0&&o<=mins)continue;return {known:true,open:false,opensInDays:d,opensAt:o}}}
  return {known:true,open:false}}
function fmtMins(m){const h=Math.floor(m/60)%24,mi=m%60,ap=h<12?'AM':'PM',h12=h%12||12;return h12+(mi?':'+String(mi).padStart(2,'0'):'')+' '+ap}
function closedLabel(st){if(st.opensAt==null)return 'Closed';return 'Opens '+(st.opensInDays===0?'':st.opensInDays===1?'tomorrow ':['','','in 2 days ','in 3 days ','in 4 days ','in 5 days ','in 6 days ','next week '][st.opensInDays]||'')+fmtMins(st.opensAt)}
