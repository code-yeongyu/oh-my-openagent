<<<<<<<< HEAD:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yhedqw9v-4mnI18krt5W_kPae.js
// omo:uieL2reKmIBgW-i1_rJi5fxbTg2M9sXwl1GP7zAYd3Q:g1yUytaIyex6CMHy3KybbGBRna2UzZLcYqk8xho_Ppk
|||||||| 122b3fe552:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yhedqw9v-ly61Ae4ViFfpUDuK.js
// omo:wLUW0VJ_DCigsrVhPF_RPq5Vrk6PqApjuX6ooIqXw-w:g1yUytaIyex6CMHy3KybbGBRna2UzZLcYqk8xho_Ppk
========
// omo:BDS754yhqc14m-EOa-Q6XH-yAQO5-uB-qrk84AMM9bQ:g1yUytaIyex6CMHy3KybbGBRna2UzZLcYqk8xho_Ppk
>>>>>>>> origin/dev:packages/omo-senpi/plugin/runtime/omo-sdk/chunk-yhedqw9v-xSA1b4ZRM5hYmJx6.js
var e=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,t=/^(?:rpc-\d+|[A-Za-z0-9_-]{16,})$/,r=/^rpc-\d+$/,a=/^[A-Za-z0-9_-]{22}$/,i=t=>e.test(t)||r.test(t)||a.test(t),n=/^[0-9a-f]{8}[0-9a-f-]*$/i,f=6,s="here",d=/^([^/]+)\/([^/]+)$/,c=/^[A-Za-z]:/,o=/^[.~]/;function $(e){let t=e.trim();if("self"===t)return{kind:"self"};let r=d.exec(t),a=r?.[1],i=r?.[2];return void 0===a||void 0===i||/\.jsonl$/i.test(t)||t.includes("\\")||c.test(a)||o.test(a)?{kind:"bare",text:t}:{kind:"device",device:a,thread:i,text:t}}var l=(e,t)=>`${e}/${t}`;function u(e){return e.normalize("NFKC").trim().toLowerCase().replace(/\s+/g," ")}export{s as $n,u as At,e as It,l as Jt,$ as as,f as cd,n as dd,i as dr,t as ss};