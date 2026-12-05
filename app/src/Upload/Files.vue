<template lang="pug">
  div.upload-files
    .panel.panel-default(:class="{'panel-primary': !disabled}")
      .panel-heading
        span.pull-right(v-show="bucketSize > 0") {{ humanFileSize(bucketSize) }}
        strong {{ $root.lang.files }}
      .panel-body
        .empty-files-big-plus(
          :style="{cursor: disabled ? 'default' : 'pointer'}",
          v-show="files.length === 0",
          tabindex="0",
          role="button",
          @click="triggerFileInput()",
          @keydown.enter.prevent="triggerFileInput()",
          @keydown.space.prevent="triggerFileInput()"
        )
          a
            icon(name="plus", scale="4")
            br
            |  {{ $root.lang.dropFilesHere }}
        table.table.table-striped
          tbody
            tr(v-for="file in files")
              td.file-icon
                file-icon(:file="file._File")
              td
                p
                  strong  {{ file.name }}
                  small  ({{ file.humanSize }})
                p
                  input.form-control.input-sm(type="text", :placeholder="$root.lang.comment", v-model="file.comment", :disabled="disabled")
                .alert.alert-danger(v-if="file.error")
                  icon.fa-fw(name="exclamation-triangle")
                  |  {{ file.error }}
                .progress(v-show="!file.error && (state === 'uploading' || state === 'uploaded')")
                  .progress-bar.progress-bar-success.progress-bar-striped(:style="{width: file.progress.percentage+'%'}", :class="{active:!file.uploaded}")
              td.btns
                a(
                  style="cursor:pointer",
                  @click="$store.dispatch('upload/removeFile', file)",
                  @keydown.enter.prevent="$store.dispatch('upload/removeFile', file)",
                  @keydown.space.prevent="$store.dispatch('upload/removeFile', file)",
                  v-show="!disabled || bucketSizeError",
                  tabindex="0",
                  role="button"
                )
                  icon(name="times")

        input#fileInput(type="file", @change="$store.dispatch('upload/addFiles', $event.target.files)", multiple="", :disabled="disabled", style="display: none")
        .text-right
          a.btn.btn-success.btn-sm(
            @click="triggerFileInput()",
            @keydown.enter.prevent="triggerFileInput()",
            @keydown.space.prevent="triggerFileInput()",
            :disabled="disabled",
            v-show="files.length>0",
            tabindex="0",
            role="button"
          )
            icon(name="plus-circle")
</template>


<script type="text/babel">
  import 'vue-awesome/icons/exclamation-triangle'
  import 'vue-awesome/icons/plus'
  import 'vue-awesome/icons/plus-circle'
  import 'vue-awesome/icons/times'
  import { mapGetters, mapState } from 'vuex';
  import FileIcon from '../common/FileIcon.vue';
  import { humanFileSize } from "./store/upload";

  export default {
    name: 'Files',

    components: { FileIcon },

    computed: {
      ...mapState('upload', ['files']),
      ...mapState(['state',]),
      ...mapGetters('upload', ['bucketSize', 'bucketSizeError']),
      ...mapGetters(['disabled']),
    },

    mounted() {
      this.installDropHandler();
    },

    beforeDestroy() {
      if (this.dragDropCleanup) this.dragDropCleanup();
    },

    watch: {
      state: function(state) {
        if(state === 'uploading') {
          if (this.dragDropCleanup) this.dragDropCleanup();
        }
      }
    },

    methods: {
      humanFileSize,
      triggerFileInput() {
        if (this.disabled) return;
        const input = document.getElementById('fileInput');
        if (input) input.click();
      },

      // Dopame's dataTransfer.items may contain entries whose
      // webkitGetAsEntry() is null. Do not hand those to drag-drop: use the
      // plain FileList first, and only fall back to items/entries with guards.
      async filesFromDrop(dataTransfer) {
        const files = [];
        if (!dataTransfer) return files;

        try {
          if (dataTransfer.files) {
            for (const file of Array.from(dataTransfer.files)) {
              if (file) files.push(file);
            }
          }
        } catch (e) {
          console.warn('Could not read dataTransfer.files', e);
        }

        let items = [];
        try {
          items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
        } catch (e) {
          items = [];
        }

        if (!files.length) {
          for (const item of items) {
            if (!item || item.kind !== 'file') continue;
            try {
              const file = item.getAsFile && item.getAsFile();
              if (file) files.push(file);
            } catch (e) {}
          }
        }

        if (!files.length) {
          for (const item of items) {
            if (!item || item.kind !== 'file' || typeof item.webkitGetAsEntry !== 'function') continue;
            let entry = null;
            try {
              entry = item.webkitGetAsEntry();
            } catch (e) {
              entry = null;
            }
            if (!entry) continue; // Dopame can return null here
            if (entry.isFile) {
              await new Promise(resolve => {
                try {
                  entry.file(file => {
                    if (file) files.push(file);
                    resolve();
                  }, () => resolve());
                } catch (e) {
                  resolve();
                }
              });
            }
            // Directories are intentionally skipped; the original UI only
            // adds files and this avoids a second unguarded traversal path.
          }
        }

        return files;
      },

      installDropHandler() {
        const body = document.body;
        let entered = 0;

        const hasFiles = event => {
          const dataTransfer = event && event.dataTransfer;
          if (!dataTransfer) return false;
          try {
            if (dataTransfer.types && Array.from(dataTransfer.types).indexOf('Files') !== -1) return true;
            if (dataTransfer.items) {
              return Array.from(dataTransfer.items).some(item => item && item.kind === 'file');
            }
          } catch (e) {}
          return false;
        };

        const onDragEnter = event => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          entered += 1;
          body.classList.add('drag');
        };

        const onDragOver = event => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
          body.classList.add('drag');
        };

        const onDragLeave = event => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.stopPropagation();
          entered = Math.max(0, entered - 1);
          if (entered === 0) body.classList.remove('drag');
        };

        const onDrop = async event => {
          event.preventDefault();
          event.stopPropagation();
          entered = 0;
          body.classList.remove('drag');
          if (this.disabled) return;
          const files = await this.filesFromDrop(event.dataTransfer);
          if (files.length) {
            this.$store.dispatch('upload/addFiles', files);
          }
        };

        body.addEventListener('dragenter', onDragEnter, false);
        body.addEventListener('dragover', onDragOver, false);
        body.addEventListener('dragleave', onDragLeave, false);
        body.addEventListener('drop', onDrop, false);

        this.dragDropCleanup = () => {
          body.classList.remove('drag');
          body.removeEventListener('dragenter', onDragEnter, false);
          body.removeEventListener('dragover', onDragOver, false);
          body.removeEventListener('dragleave', onDragLeave, false);
          body.removeEventListener('drop', onDrop, false);
        };
      },
    }
  };
</script>
