import { preparePgTemplate } from './helpers/pg.js';

export default async function setup() {
  const url = process.env.DATABASE_URL_TEST;
  if (url) await preparePgTemplate(url);
}
