(() => {
  if (!location.hostname.includes('nexusmods.com')) return;

  const params = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const fileId = params.get('file_id');
  const autoStart = hashParams.get('autodownload') === '1' || Boolean(fileId);

  let clickedManual = false;
  let clickedSlow = false;

  const findSlowBtn = () =>
    document.getElementById('slowDownloadButton') ||
    [...document.querySelectorAll('button, a')].find((el) =>
      /slow download/i.test(el.textContent || '')
    );

  const findManualBtn = () => {
    if (!fileId) return null;
    const container =
      document.querySelector(`[data-id="${fileId}"]`) ||
      document.querySelector(`#file-expander-header-${fileId}`)?.nextElementSibling ||
      document;

    return [...container.querySelectorAll('a, button')].find((el) => {
      const href = el.getAttribute('href') || '';
      const text = el.textContent || '';
      return (href.includes(`file_id=${fileId}`) && !href.includes('nmm=1')) || /manual download/i.test(text);
    });
  };

  const timer = setInterval(() => {
    const slowBtn = findSlowBtn();
    if (slowBtn && !clickedSlow) {
      clickedSlow = true;
      slowBtn.click();
      clearInterval(timer);
      return;
    }

    if (autoStart && !clickedManual && !slowBtn) {
      const manualBtn = findManualBtn();
      if (manualBtn) {
        clickedManual = true;
        manualBtn.click();
      }
    }
  }, 600);

  setTimeout(() => clearInterval(timer), 30000);
})();
