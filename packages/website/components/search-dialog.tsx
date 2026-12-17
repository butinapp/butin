'use client'

import { useStaticSearch } from 'fumadocs-core/search/client'
import {
  SearchDialog,
  SearchDialogClose,
  SearchDialogContent,
  SearchDialogFooter,
  SearchDialogHeader,
  SearchDialogIcon,
  SearchDialogInput,
  SearchDialogList,
  SearchDialogOverlay,
  type SharedProps
} from 'fumadocs-ui/components/dialog/search'

// Fumadocs' DefaultSearchDialog on the static index: `useStaticSearch` downloads the whole exported index once and
// queries it in the browser, since the site has no server to answer a search route. RootProvider has no static switch,
// so replacing the dialog is the extension point, and this file must be re-diffed against the shipped component on a
// fumadocs bump.
//
// `from` must match the route path in app/static.json/route.ts.
export default function StaticSearchDialog(props: SharedProps) {
  const search = useStaticSearch({ from: '/static.json' })

  return (
    <SearchDialog {...search} {...props}>
      <SearchDialogOverlay />
      <SearchDialogContent>
        <SearchDialogHeader>
          <SearchDialogIcon />
          <SearchDialogInput />
          <SearchDialogClose />
        </SearchDialogHeader>
        <SearchDialogList />
      </SearchDialogContent>
      <SearchDialogFooter />
    </SearchDialog>
  )
}
