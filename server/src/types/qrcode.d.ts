declare module "qrcode" {
  export function toDataURL(text: string): Promise<string>;
  const qrcode: { toDataURL: (text: string) => Promise<string> };
  export default qrcode;
}
