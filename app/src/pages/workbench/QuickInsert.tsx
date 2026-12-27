import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import type { NodeDefinition } from '@/lib/types'
import { categories, names, type GraphNode } from './graph'
import { candidates, type Placement } from './insert'
import { NodeIcon } from './GraphView'

export function QuickInsert({
  placement,
  nodes,
  catalog,
  insert,
  close,
}: {
  placement: Placement
  nodes: GraphNode[]
  catalog: NodeDefinition[]
  insert: (item: NodeDefinition) => void
  close: () => void
}) {
  const title = placement.split ? '在连线中插入节点' : placement.from ? '连接下一步' : '快速添加节点'
  const list = candidates(placement, nodes, catalog)
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <PopoverAnchor style={{ position: 'fixed', left: placement.screen.x, top: placement.screen.y }} />
      <PopoverContent
        aria-label={title}
        align="start"
        collisionPadding={10}
        className="w-[min(18rem,92vw)] overflow-hidden rounded-xl p-0"
      >
        <Command label={title} loop className="max-h-[var(--radix-popover-content-available-height)]">
          <div className="flex items-center justify-between px-3 pt-3 text-xs font-medium">
            {title}
            <span className="text-muted-foreground">Esc</span>
          </div>
          <CommandInput autoFocus aria-label="搜索可用节点" placeholder="搜索节点名称或类型…" />
          <CommandList className="pretty-scroll max-h-64 p-1">
            <CommandEmpty>没有匹配的可用节点</CommandEmpty>
            {list.map((item) => {
              const name = names[item.type] || item.name
              const category = categories[item.category] || item.category
              return (
                <CommandItem
                  key={item.type}
                  value={item.type}
                  keywords={[name, category, item.name]}
                  aria-label={name}
                  data-tip={title + ' · ' + name}
                  onSelect={() => insert(item)}
                  className="cursor-pointer gap-2 py-2 text-xs"
                >
                  <NodeIcon type={item.type} category={item.category} />
                  {name}
                  <span className="ml-auto text-muted-foreground">{category}</span>
                </CommandItem>
              )
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
