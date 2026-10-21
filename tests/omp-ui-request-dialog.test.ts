import { flushPromises, shallowMount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OmpSession } from '@/services/omp/rpc-client'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'

const mocks = vi.hoisted(() => ({
  openExternalUrl: vi.fn(),
}))

vi.mock('@/api/omp/commands', () => ({
  openExternalUrl: mocks.openExternalUrl,
}))

vi.mock('@/composables/useLocale', () => ({
  useLocale: () => ({ t: (key: string) => key }),
}))

function sessionWithOpenUrl(url: string) {
  const respondUi = vi.fn().mockResolvedValue(undefined)
  const session = {
    state: {
      uiRequests: [
        {
          id: 'ui-request-1',
          kind: 'open_url',
          title: '打开链接',
          message: '',
          url,
        },
      ],
    },
    respondUi,
  } as unknown as OmpSession
  return { respondUi, session }
}

describe('UiRequestDialog open_url', () => {
  beforeEach(() => {
    mocks.openExternalUrl.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('交给后端打开，不直接调用 window.open', async () => {
    const nativeOpen = vi.spyOn(window, 'open').mockImplementation(() => null)
    const { respondUi, session } = sessionWithOpenUrl('https://example.com/docs')

    const wrapper = shallowMount(UiRequestDialog, { props: { session } })
    await flushPromises()

    expect(mocks.openExternalUrl).toHaveBeenCalledWith('https://example.com/docs')
    expect(nativeOpen).not.toHaveBeenCalled()
    expect(respondUi).toHaveBeenCalledWith('ui-request-1', { confirmed: true })

    wrapper.unmount()
  })
})
