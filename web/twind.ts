import { cssom, twind } from '@twind/core';
import presetTailwind from '@twind/preset-tailwind';

// Use a constructed sheet so the local server can retain its strict style CSP.
const sheet = new CSSStyleSheet();
document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
export const tw = twind(
  {
    presets: [presetTailwind({ disablePreflight: true })],
    theme: {
      extend: {
        colors: {
          ink: '#243c35',
          muted: '#5c6856',
          green: '#315c49',
          line: '#e5e7df',
          paper: '#fffefa',
          canvas: '#f5f4ee',
        },
        fontFamily: {
          sans: [
            'Inter',
            'PingFang SC',
            'Microsoft YaHei',
            'system-ui',
            'sans-serif',
          ],
          serif: ['Georgia', 'serif'],
        },
      },
      screens: {
        sm: '650px',
        tablet: '860px',
        desktop: '1101px',
        wide: '1600px',
      },
    },
  },
  cssom(sheet),
);

export const buttons = {
  base: 'inline-flex min-h-[43px] items-center justify-center gap-[10px] rounded-[7px] border border-transparent px-[10px] py-[9px] text-sm font-medium no-underline transition-colors active:translate-y-px desktop:px-[15px]',
  primary: 'bg-green text-[#fffef7] hover:bg-[#254b39]',
  secondary: 'border-[#dce3d3] bg-[#f9faf4] text-[#54704c] hover:bg-[#eef2e5]',
  small: '!min-h-[36px] whitespace-nowrap !px-3 !py-[5px] !text-[12px]',
};
