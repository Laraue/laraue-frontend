// The Vocabulary Bot landing is its own site (MIN-78): English at the root, Russian at /ru.
export const useWordquizUrl = () => {
  const { locale } = useI18n()

  return computed(() => locale.value === 'ru' ? 'https://wordquiz.laraue.com/ru' : 'https://wordquiz.laraue.com/')
}
