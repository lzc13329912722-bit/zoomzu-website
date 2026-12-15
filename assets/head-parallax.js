(function(){
  var vids = document.querySelectorAll('.head__vid, .hero__video');
  if (!vids.length) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var ticking = false;
  function update(){
    ticking = false;
    var vh = window.innerHeight || 1;
    var SMALL = window.innerWidth <= 820;
    for (var i = 0; i < vids.length; i++){
      var v = vids[i];
      var isHero = v.classList.contains('hero__video');
      var box = isHero ? (v.closest('.hero') || v.parentElement) : (v.closest('.head') || v.parentElement);
      var r = box.getBoundingClientRect();
      if (r.bottom < -100 || r.top > vh + 100) continue;
      var p = isHero
        ? Math.max(0, Math.min(1, (window.scrollY || window.pageYOffset || 0) / (vh * 0.7)))
        : Math.max(0, Math.min(1, -r.top / (r.height || 1)));
      if (SMALL){ v.style.transform = 'none'; continue; }
      var scale = 1.04 + p * 0.14;
      var ty = p * -12;
      v.style.transform = 'scale(' + scale.toFixed(3) + ') translate3d(0,' + ty.toFixed(1) + 'px,0)';
    }
  }
  function onScroll(){ if (!ticking){ ticking = true; requestAnimationFrame(update); } }
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  update();
})();
