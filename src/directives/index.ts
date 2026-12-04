import type { App } from 'vue'
import auth from './modules/auth'
import { localSelectAll } from './modules/localSelectAll'

const directives = {
  install(app: App) {
    app.directive('auth', auth)
    app.directive('local-select-all', localSelectAll)
  },
}

export default directives
