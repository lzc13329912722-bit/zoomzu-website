(function(){
  var LANGS=[["en","English"],["zh","中文"],["hi","हिन्दी"],["ur","اردو"],["ar","العربية"],["es","Español"],["ru","Русский"],["tr","Türkçe"],["id","Bahasa Indonesia"],["th","ไทย"],["vi","Tiếng Việt"],["ko","한국어"]];
  var cur=document.documentElement.lang||"en";
  var host=document.getElementById("langSwitch");
  if(!host) return;
  host.style.position="relative";
  var style=document.createElement("style");
  style.textContent=".lsw-btn{display:flex;align-items:center;gap:6px;border:1px solid var(--line);background:#fff;padding:9px 12px;font-size:12px;font-weight:600;color:var(--blue);cursor:pointer}.lsw-menu{position:absolute;right:0;top:calc(100% + 6px);background:#fff;border:1px solid var(--line);box-shadow:0 14px 40px rgba(27,77,140,.14);min-width:160px;max-height:70vh;overflow:auto;display:none;z-index:80}.lsw-open .lsw-menu{display:block}.lsw-menu a{display:block;padding:10px 14px;font-size:13px;color:#1A1A1A}.lsw-menu a:hover{background:#F4F8FC;color:#1B4D8C}.lsw-menu a.on{color:#1B4D8C;font-weight:700} @media(max-width:820px){.lsw-btn{padding:8px 9px;font-size:11px}} @media(max-width:380px){.lsw-btn{font-size:10px;padding:7px 7px}}";
  document.head.appendChild(style);
  var curName=(LANGS.filter(function(l){return l[0]===cur;})[0]||LANGS[0])[1];
  host.innerHTML='<button class="lsw-btn" type="button">'+curName+' ▾</button><div class="lsw-menu">'+LANGS.map(function(l){return '<a href="#" data-l="'+l[0]+'" class="'+(l[0]===cur?'on':'')+'">'+l[1]+'</a>';}).join("")+'</div>';
  var btn=host.querySelector(".lsw-btn");
  btn.addEventListener("click",function(e){e.stopPropagation();host.classList.toggle("lsw-open");});
  document.addEventListener("click",function(){host.classList.remove("lsw-open");});
  host.querySelectorAll(".lsw-menu a").forEach(function(a){
    a.addEventListener("click",function(e){
      e.preventDefault();
      try{localStorage.setItem("zoomzu-lang",a.getAttribute("data-l"));}catch(err){}
      var f=location.pathname.split("/").pop()||"index.html";
      location.href="../"+a.getAttribute("data-l")+"/"+f;
    });
  });
})();