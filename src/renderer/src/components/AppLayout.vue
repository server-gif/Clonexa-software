<template>
  <v-layout class="fill-height">
    <!-- Sidebar -->
    <v-navigation-drawer
      v-model="drawer"
      :width="250"
      permanent
      class="border-e"
    >
      <div class="pa-3">
        <div class="mb-3">
          <img :src="logoUrl" alt="Clonexa" class="app-logo" />
        </div>

        <v-btn
          color="primary"
          block
          prepend-icon="mdi-web"
          @click="createNewProject('normal')"
          class="mb-2"
        >
          {{ t('sidebar.newNormal') }}
        </v-btn>
        <v-btn
          color="deep-purple"
          variant="tonal"
          block
          prepend-icon="mdi-incognito"
          @click="createNewProject('cloaking')"
          class="mb-3"
        >
          {{ t('sidebar.newCloaking') }}
        </v-btn>
      </div>

      <Sidebar />

      <!-- Bottom: Settings and About links -->
      <template #append>
        <v-divider />
        <v-list density="compact">
          <v-list-item
            prepend-icon="mdi-cog-outline"
            :title="t('settings.title')"
            @click="router.push('/settings')"
            :active="route.path === '/settings'"
          />
          <v-list-item
            prepend-icon="mdi-information-outline"
            :title="t('about.title')"
            @click="router.push('/about')"
            :active="route.path === '/about'"
          />
        </v-list>
      </template>
    </v-navigation-drawer>

    <!-- Main content -->
    <v-main class="fill-height" style="overflow-y: auto">
      <router-view />
    </v-main>
  </v-layout>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useProjectStore } from '../stores/project-store'
import Sidebar from './Sidebar.vue'
import logoUrl from '../assets/clonexa.png'

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const projectStore = useProjectStore()
const drawer = ref(true)

async function createNewProject(mode: 'normal' | 'cloaking' = 'normal'): Promise<void> {
  try {
    // Reuse an untouched blank project of the same mode instead of piling up
    // "New Project" rows when the button is clicked repeatedly.
    await projectStore.loadProjects()
    const blank = projectStore.projects.find(
      (p) => p.name === 'New Project' && (p.url === 'https://' || p.url === '') && p.status === 'idle' && p.mode === mode
    )
    const project = blank ?? (await projectStore.createProject({
      name: 'New Project',
      url: 'https://',
      mode,
      // Keep empty so DownloadForm can derive baseDir from settings.defaultOutputDir correctly.
      outputDir: '',
      // Both modes default to a full-site clone (unlimited depth/pages, sitemap
      // seeding on) so Normal mirrors the entire site, every page, by default.
      config: { maxDepth: 0, maxPages: 0, useSitemaps: true }
    }))
    router.push(`/project/${project.id}`)
  } catch (err) {
    console.error('Failed to create project:', err)
  }
}
</script>

<style scoped>
.app-logo {
  height: 44px;
  max-width: 100%;
  object-fit: contain;
  display: block;
}
</style>
