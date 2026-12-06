// The one reader of Codex config overrides, against codex-cli's own parser
// (codex-rs/utils/cli/src/config_override.rs): `-c`/`--config` spaced, attached or `=`-joined, a
// value split at its first `=` and read as TOML, and a later override replacing whatever its path
// held, a whole table included. Keys are decoded by the repository's TOML reader: quoted keys with
// every escape TOML gives, `\U` included, which JSON does not.
import { describe, expect, test } from 'bun:test';
import { codexConfigArg, codexConfigOverrides, codexConfigSets, codexConfigWithout } from '../../src/launch/codex-config.ts';

const KEY = 'notice.hide_rate_limit_model_nudge';

describe('the argument reader', () => {
  test('takes every spelling clap accepts for -c/--config', () => {
    expect(codexConfigArg('-c', 'k=v')).toEqual({ value: 'k=v', took: 1 });
    expect(codexConfigArg('--config', 'k=v')).toEqual({ value: 'k=v', took: 1 });
    expect(codexConfigArg('-ck=v', 'next')).toEqual({ value: 'k=v', took: 0 });
    expect(codexConfigArg('-c=k=v', 'next')).toEqual({ value: 'k=v', took: 0 });
    expect(codexConfigArg('--config=k=v', 'next')).toEqual({ value: 'k=v', took: 0 });
  });

  test('takes no other option, and no flag with nothing after it', () => {
    expect(codexConfigArg('-c', undefined)).toBeNull();
    expect(codexConfigArg('--config', undefined)).toBeNull();
    expect(codexConfigArg('-C', '/tmp')).toBeNull();
    expect(codexConfigArg('--cd', '/tmp')).toBeNull();
    expect(codexConfigArg('--configure', 'x')).toBeNull();
    expect(codexConfigArg('-s', 'read-only')).toBeNull();
  });

  test('reads overrides in order, and none after a bare --', () => {
    expect(codexConfigOverrides(['codex', '-c', 'a=1', '-cb=2', 'resume', '--config=c=3', '--', '-c', 'd=4'])).toEqual(['a=1', 'b=2', 'c=3']);
  });
});

describe('whether the overrides set a key', () => {
  test('a pair for the key, or a parent table holding it, sets it', () => {
    expect(codexConfigSets([`${KEY}=false`], KEY)).toBe(true);
    expect(codexConfigSets([` ${KEY} = false `], KEY)).toBe(true);
    expect(codexConfigSets(['notice={hide_rate_limit_model_nudge=false}'], KEY)).toBe(true);
    expect(codexConfigSets(['notice = { "hide_rate_limit_model_nudge" = false, other = 1 }'], KEY)).toBe(true);
    expect(codexConfigSets(["notice={'hide_rate_limit_model_nudge'=false}"], KEY)).toBe(true);
  });

  test('a table without the key, another key, or a value that is no table does not', () => {
    expect(codexConfigSets(['notice={hide_full_access_warning=true}'], KEY)).toBe(false);
    expect(codexConfigSets(['notice.hide_full_access_warning=true'], KEY)).toBe(false);
    expect(codexConfigSets(['notice=plain'], KEY)).toBe(false);
    expect(codexConfigSets(['notice={hide_rate_limit_model_nudge=false'], KEY)).toBe(false);
    expect(codexConfigSets(['model="o3"'], KEY)).toBe(false);
    expect(codexConfigSets([], KEY)).toBe(false);
  });

  test('a quoted key is decoded as TOML decodes it, \\U and \\u escapes and literal strings alike', () => {
    const escaped = [
      'notice={"hide_rate_limit_model_nud\\U00000067e"=false, hide_full_access_warning=true}',
      'notice={"hide_rate_limit_model_nud\\u0067e"=false, hide_full_access_warning=true}',
      "notice={'hide_rate_limit_model_nudge'=false, hide_full_access_warning=true}",
      'notice={"x".y=1, "hide_rate_limit_model_nudg\\u0065"=true}',
      'notice = { "hide_rate_limit_model_nudge" . "z" = 1 }',
    ];
    for (const override of escaped) expect(codexConfigSets([override], KEY)).toBe(true);
    // In the -c key too: quoted, escaped and dotted parts.
    for (const override of [
      'notice."hide_rate_limit_model_nud\\U00000067e"=false',
      "'notice'.'hide_rate_limit_model_nudge'=false",
      '"notice" . "hide_rate_limit_model_nudg\\u0065"=false',
      '"notice"={hide_rate_limit_model_nudge=false}',
    ]) {
      expect(codexConfigSets([override], KEY)).toBe(true);
    }
    // An escape TOML does not have makes no TOML table: the CLI reads that value as a string.
    expect(codexConfigSets(['notice={"hide_rate_limit_model_nud\\x67e"=false}'], KEY)).toBe(false);
    // A key that decodes to another name is another key.
    expect(codexConfigSets(['notice={"hide_rate_limit_model_nud\\u0068e"=false}'], KEY)).toBe(false);
  });

  test('a later parent table replaces an earlier pair; a later pair goes into an earlier table', () => {
    expect(codexConfigSets([`${KEY}=false`, 'notice={other=1}'], KEY)).toBe(false);
    expect(codexConfigSets(['notice={hide_rate_limit_model_nudge=false}', 'notice.other=1'], KEY)).toBe(true);
    expect(codexConfigSets(['notice={other=1}', `${KEY}=false`], KEY)).toBe(true);
  });
});

describe('an override without a key', () => {
  test('the key itself, or a value below it, is dropped whole', () => {
    expect(codexConfigWithout(`${KEY}=true`, [KEY])).toBeNull();
    expect(codexConfigWithout(`${KEY}.deeper=1`, [KEY])).toBeNull();
  });

  test('a parent table loses that field and keeps every sibling as written', () => {
    expect(codexConfigWithout('notice={hide_rate_limit_model_nudge=true, other = "a,b}"}', [KEY])).toBe('notice={other = "a,b}"}');
    expect(codexConfigWithout('notice = { x = [1, {y = 2}], "hide_rate_limit_model_nudge" = true, z = \'q\' }', [KEY]))
      .toBe('notice={x = [1, {y = 2}], z = \'q\'}');
    expect(codexConfigWithout('notice={hide_rate_limit_model_nudge=true}', [KEY])).toBe('notice={}');
  });

  test('a quoted key with any escape is taken out, and every sibling stays as written', () => {
    for (const field of ['"hide_rate_limit_model_nud\\U00000067e"', '"hide_rate_limit_model_nud\\u0067e"', "'hide_rate_limit_model_nudge'"]) {
      expect(codexConfigWithout(`notice={${field}=true, hide_full_access_warning=true}`, [KEY])).toBe('notice={hide_full_access_warning=true}');
      expect(codexConfigWithout(`notice = { "a\\u0062" = 1, ${field} = true }`, [KEY])).toBe('notice={"a\\u0062" = 1}');
    }
    for (const override of [
      'notice."hide_rate_limit_model_nud\\U00000067e"=false',
      "'notice'.'hide_rate_limit_model_nudge'=false",
    ]) {
      expect(codexConfigWithout(override, [KEY])).toBeNull();
    }
    expect(codexConfigWithout('"notice"={hide_rate_limit_model_nudge=true, b=2}', [KEY])).toBe('"notice"={b=2}');
    // A value TOML does not read is the CLI's string, not a table, and passes as written.
    const invalid = 'notice={"hide_rate_limit_model_nud\\x67e"=true, b=2}';
    expect(codexConfigWithout(invalid, [KEY])).toBe(invalid);
  });

  test('a deeper key is taken out of nested tables and dotted keys alike', () => {
    expect(codexConfigWithout('a={b={c=1, d=2}, e=3}', ['a.b.c'])).toBe('a={b={d=2}, e=3}');
    expect(codexConfigWithout('a={b.c=1, b.d=2}', ['a.b.c'])).toBe('a={b.d=2}');
  });

  test('anything else is left exactly as written', () => {
    for (const override of ['notice={other=1}', 'notice.other=1', 'model="o3"', 'notice=[1, 2]', 'notice=plain', 'no equals sign']) {
      expect(codexConfigWithout(override, [KEY])).toBe(override);
    }
  });
});
