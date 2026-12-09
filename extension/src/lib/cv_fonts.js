// Tailored CV fonts (OFL), bundled as bytes: the extension has no disk for cv_pdf_writer to read.
import montserratLight from './cvfonts/Montserrat-Light.ttf';
import montserratBold from './cvfonts/Montserrat-Bold.ttf';
import lora from './cvfonts/Lora-Regular.ttf';
import dmSans from './cvfonts/DMSans-Regular.ttf';
import dmSansBold from './cvfonts/DMSans-Bold.ttf';
import dmSansItalic from './cvfonts/DMSans-Italic.ttf';

globalThis.__jobaiCvFonts = {
  'Montserrat-Light.ttf': montserratLight,
  'Montserrat-Bold.ttf': montserratBold,
  'Lora-Regular.ttf': lora,
  'DMSans-Regular.ttf': dmSans,
  'DMSans-Bold.ttf': dmSansBold,
  'DMSans-Italic.ttf': dmSansItalic,
};
