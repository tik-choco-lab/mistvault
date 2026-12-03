import { useLayoutEffect, useState } from 'preact/hooks'
import type { VaultController, VaultView } from '../controller.js'
import type { VaultPanelController } from '../remote.js'
export function useVault(controller: VaultController): VaultView
export function useVault(controller: VaultPanelController): VaultView | undefined
export function useVault(controller: VaultPanelController): VaultView | undefined {
  return useVaultView(controller)
}
type Source<V> = { getView?(): V | undefined; subscribe(cb: (view: V) => void): () => void }
export function useVaultView<V>(controller: Source<V> & { getView(): V }): V
export function useVaultView<V>(controller: Source<V>): V | undefined
export function useVaultView<V>(controller: Source<V>): V | undefined {
  const [state, setState] = useState(() => ({ controller, view: controller.getView?.() }))
  useLayoutEffect(() => {
    let live = true
    setState({ controller, view: controller.getView?.() })
    const off = controller.subscribe(view => { if (live) setState({ controller, view }) })
    return () => { live = false; off() }
  }, [controller])
  return state.controller === controller ? state.view : controller.getView?.()
}
