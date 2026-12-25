// Set the appearance before first paint to avoid a light/dark flash.
(function () {
  var root = document.documentElement;
  root.dataset.appearance = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark' : 'light';
})();
