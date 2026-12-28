import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { ActionButton } from '@/components/action-button'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import type { NodeDefinition } from '@/lib/types'
import { categories, names, portTitles, type GraphNode } from './graph'
import { candidates, type Placement } from './insert'
import { NodeIcon } from './GraphView'

export function QuickInsert({
  placement,
  nodes,
  catalog,
  insert,
  back,
  close,
}: {
  placement: Placement
  nodes: GraphNode[]
  catalog: NodeDefinition[]
  insert: (item: NodeDefinition, via?: string) => void
  back: () => void
  close: () => void
}) {
  const { outputs } = placement
  const title = outputs
    ? '选择连接下游的出口'
    : placement.split
      ? '在连线中插入节点'
      : placement.from
        ? '连接下一步'
        : '快速添加节点'
  const list = outputs ? [] : candidates(placement, nodes, catalog)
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
        <Command key={title} label={title} loop className="max-h-[var(--radix-popover-content-available-height)]">
          <div className="flex items-center justify-between px-3 pt-3 text-xs font-medium">
            {outputs && (
              <ActionButton
                label="返回节点选择"
                tooltip="重新选择要插入的节点"
                variant="ghost"
                size="icon-sm"
                onClick={back}
              >
                <ArrowLeft aria-hidden />
              </ActionButton>
            )}
            {title}
            <span className="text-muted-foreground">Esc</span>
          </div>
          <CommandInput
            autoFocus
            aria-label={outputs ? '搜索输出端口' : '搜索可用节点'}
            placeholder={outputs ? '搜索分支出口…' : '搜索节点名称或类型…'}
          />
          <CommandList className="pretty-scroll max-h-64 p-1">
            <CommandEmpty>没有匹配的可用节点</CommandEmpty>
            {outputs?.ports.map((port) => {
              const name = portTitles[port] || port
              return (
                <CommandItem
                  key={port}
                  value={port}
                  keywords={[name]}
                  aria-label={name}
                  data-tip={'将「' + name + '」出口接入原下游节点'}
                  onSelect={() => insert(outputs.item, port)}
                  className="cursor-pointer gap-2 py-2 text-xs"
                >
                  <ArrowRight aria-hidden /> {name}
                  <span className="ml-auto text-muted-foreground">{port}</span>
                </CommandItem>
              )
            })}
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
