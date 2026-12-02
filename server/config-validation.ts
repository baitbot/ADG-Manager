import { validateConfig as validateConfigShape } from '../src/models/config-validation'

export function validateConfig(value: unknown) {
  return validateConfigShape(value, (name) => process.env[name])
}
