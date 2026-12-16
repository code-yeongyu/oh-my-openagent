<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-f8adjwna-c0qiGjdfXdWuwpLK.js
// omo:gwz9sr98RsEJ-Pvs3bH1jwnnpAuqBt3cQWAuEgc6CW4:44vfGT1WJ0DUjzGv4A-_jcQYrN1gsikTWNJwizJpP3I
|||||||| 0bb851995f:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-f8adjwna-IUv_WvzFR6SrnWBp.js
// omo:LRSzyJ52YUM-ISqAiUF5pAyAOfBaEN_1elbQH-HHN2A:44vfGT1WJ0DUjzGv4A-_jcQYrN1gsikTWNJwizJpP3I
========
// omo:BS8ZzQ9WwZy_mNZy1ARgaKKDwkY3JtfJxGTQ0yhu9fc:44vfGT1WJ0DUjzGv4A-_jcQYrN1gsikTWNJwizJpP3I
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-f8adjwna-WCRlDeqAY1NJIhnn.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{i as Jn,f as Ua,t as Wi,e as _t,n as ja,l as jt,s as kn,$ as qi,u as wt};