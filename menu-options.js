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
