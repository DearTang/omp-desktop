import type { App } from 'vue'
import auth from './modules/auth'

const directives = {
  install(app: App) {
    app.directive('auth', auth)
  },
}

export default directives
