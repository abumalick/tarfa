import { afterEach, describe, expect, it, vi } from 'vitest';
import { isIOSWebKit, isMacChromium, openTerminalLink } from './terminal-link';

describe('isIOSWebKit', () => {
  it('detects the iPhone', () => {
    const ua =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15';
    expect(isIOSWebKit(ua, 5)).toBe(true);
  });

  it('detects an iPad reporting as desktop Safari (Macintosh + touch)', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
    expect(isIOSWebKit(ua, 5)).toBe(true);
  });

  it('treats a real Mac (Macintosh, no touch) as not iOS', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
    expect(isIOSWebKit(ua, 0)).toBe(false);
  });
});

describe('isMacChromium', () => {
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

  it('detects Chrome on a Mac', () => {
    expect(isMacChromium(chrome)).toBe(true);
  });

  it('leaves out Safari on a Mac, and Chrome elsewhere', () => {
    expect(isMacChromium('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15')).toBe(false);
    expect(isMacChromium(chrome.replace('Macintosh; Intel Mac OS X 10_15_7', 'X11; Linux x86_64'))).toBe(false);
  });
});

describe('openTerminalLink', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('on iOS opens a blank window then navigates it (the popup-safe path)', () => {
    const win = { opener: {} as unknown, location: { href: '' } };
    const open = vi.fn(() => win);
    vi.stubGlobal('open', open);

    openTerminalLink('https://example.com', { ios: true });

    expect(open).toHaveBeenCalledWith();
    expect(win.location.href).toBe('https://example.com');
    expect(win.opener).toBeNull();
  });

  it('on desktop clicks a noopener external anchor (hands off to the default browser)', () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        expect(this.href).toBe('https://example.com/');
        expect(this.target).toBe('_blank');
        expect(this.rel).toBe('noopener noreferrer');
        expect(this.isConnected).toBe(true);
      });

    openTerminalLink('https://example.com/', { ios: false });

    expect(click).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(document.querySelector('a[href="https://example.com/"]')).toBeNull();
  });

  it('with share on, hands the link to the share sheet instead of opening it', () => {
    const share = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, share });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    openTerminalLink('https://example.com/', { ios: false, share: true });

    expect(share).toHaveBeenCalledWith({ url: 'https://example.com/' });
    expect(click).not.toHaveBeenCalled();
  });

  it('with share on, swallows a dismissed share sheet', async () => {
    const share = vi.fn(() => Promise.reject(new DOMException('dismissed', 'AbortError')));
    vi.stubGlobal('navigator', { ...navigator, share });

    openTerminalLink('https://example.com/', { ios: false, share: true });

    await expect(share.mock.results[0]!.value).rejects.toThrow();
  });

  it('with share on but no Web Share, opens the link as before', () => {
    vi.stubGlobal('navigator', { ...navigator, share: undefined });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    openTerminalLink('https://example.com/', { ios: false, share: true });

    expect(click).toHaveBeenCalledOnce();
  });

  it('with choosy on, hands the untouched link to Choosy without opening a tab', () => {
    const clicked: { href: string; target: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, target: this.target });
    });

    openTerminalLink('https://example.com/a?b=c%20d&e=1#f', { ios: false, choosy: true });

    expect(clicked).toEqual([{ href: 'x-choosy://open/https://example.com/a?b=c%20d&e=1#f', target: '' }]);
  });

  // As the path of an x-choosy: URL, a dot segment would climb over the host, or the scheme.
  it.each([
    ['https://github.com/../evil.example/login', 'https://github.com/evil.example/login'],
    ['https://github.com/%2e%2e/evil.example/login', 'https://github.com/evil.example/login'],
    ['https://a.example/../../../file:///etc/passwd', 'https://a.example/file:///etc/passwd'],
  ])('with choosy on, keeps %s on its host', (uri, target) => {
    const hrefs: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      hrefs.push(this.href);
    });

    openTerminalLink(uri, { ios: false, choosy: true });

    expect(hrefs).toEqual([`x-choosy://open/${target}`]);
  });

  it('with choosy on, opens anything but a web page as before', () => {
    const clicked: { href: string; target: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, target: this.target });
    });

    openTerminalLink('mailto:a@example.com', { ios: false, choosy: true });

    expect(clicked).toEqual([{ href: 'mailto:a@example.com', target: '_blank' }]);
  });
});
